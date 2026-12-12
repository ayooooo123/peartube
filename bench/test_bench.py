"""Unit tests for the Phase-1 PearTube Rust vs Bare/JS benchmark harness."""

from __future__ import annotations

import contextlib
import copy
import hashlib
import http.server
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from bench import run as bench_run
from bench.cases import p2p_range_16m
from bench.lib import hostguard, schema_check, stats, telemetry, verifier
from bench.netlab import netlab


class _RangeFixtureHandler(http.server.BaseHTTPRequestHandler):
    payload: bytes = b""
    force_status: int | None = None
    truncate_bytes: int | None = None
    delay_after_first_byte_s: float = 0.0

    def log_message(self, fmt: str, *args: Any) -> None:
        return

    def do_GET(self) -> None:
        if self.force_status is not None:
            self.send_response(self.force_status)
            self.end_headers()
            return
        total = len(self.payload)
        raw_range = self.headers.get("Range", "")
        if not raw_range.startswith("bytes="):
            self.send_response(400)
            self.end_headers()
            return
        start_s, end_s = raw_range[6:].split("-", 1)
        start = int(start_s)
        end = int(end_s) if end_s else total - 1
        chunk = self.payload[start : end + 1]
        self.send_response(206)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
        self.send_header("Content-Length", str(len(chunk)))
        self.end_headers()
        data = chunk[: self.truncate_bytes] if self.truncate_bytes is not None else chunk
        if self.delay_after_first_byte_s > 0 and len(data) > 1:
            self.wfile.write(data[:1])
            self.wfile.flush()
            time.sleep(self.delay_after_first_byte_s)
            self.wfile.write(data[1:])
            self.wfile.flush()
        else:
            self.wfile.write(data)


class TestStats(unittest.TestCase):
    def test_abba_counterbalanced_and_deterministic(self) -> None:
        o1 = stats.generate_abba_plan(pairs=6, seed=42)
        o2 = stats.generate_abba_plan(pairs=6, seed=42)
        self.assertEqual(o1, o2)
        ab = sum(1 for item in o1 if item["arms"] == ["js", "rust"])
        ba = sum(1 for item in o1 if item["arms"] == ["rust", "js"])
        self.assertEqual(ab, 3)
        self.assertEqual(ba, 3)

        h1 = stats.plan_sha256({"seed": 42, "pairs": 6, "order": o1})
        h2 = stats.plan_sha256({"seed": 42, "pairs": 6, "order": o2, "sha256": "ignored"})
        self.assertEqual(h1, h2)
        self.assertEqual(len(h1), 64)

    def test_percentiles_and_summary(self) -> None:
        s = stats.summarize_samples([10, 20, 30, 40, 50, 60, 70, 80, 90, 100])
        assert s is not None
        self.assertEqual(s["n"], 10)
        self.assertEqual(s["min"], 10.0)
        self.assertEqual(s["max"], 100.0)
        self.assertAlmostEqual(s["median"], 55.0)
        self.assertAlmostEqual(s["p50"], 55.0)
        self.assertGreater(s["p95"], 90.0)
        self.assertGreater(s["p99"], 98.0)
        self.assertGreaterEqual(s["p99_9"], s["p99"])

    def test_bca_paired_bootstrap_ci(self) -> None:
        js = [100.0, 102.0, 98.0, 101.0, 99.0, 100.5, 97.5, 103.0]
        rust = [205.0, 201.0, 196.0, 204.0, 198.0, 202.0, 195.0, 206.0]
        res = stats.paired_log_ratio_bootstrap_ci(js, rust, n_resamples=10_000, seed=7)
        self.assertEqual(res["method"], "bca")
        self.assertEqual(res["resamples"], 10_000)
        self.assertAlmostEqual(res["median_ratio"], 2.0, delta=0.05)
        self.assertGreater(res["ci_ratio_low"], 1.9)
        self.assertLess(res["ci_ratio_high"], 2.15)
        self.assertLessEqual(res["ci_log_low"], res["median_log_ratio"])
        self.assertGreaterEqual(res["ci_log_high"], res["median_log_ratio"])

    def test_wilcoxon_exact_and_asymptotic(self) -> None:
        x = [10.0, 11.0, 12.0, 13.0, 14.0, 15.0]
        y = [20.0, 22.0, 25.0, 27.0, 30.0, 34.0]
        w = stats.wilcoxon_signed_rank(x, y)
        self.assertEqual(w["method"], "exact")
        self.assertEqual(w["statistic"], 0.0)
        # 2 / 2^6 = 0.03125
        self.assertAlmostEqual(w["p_value"], 0.03125, places=6)

        x_big = [float(i) for i in range(1, 26)]
        y_big = [float(i) + 5.0 for i in range(1, 26)]
        w_big = stats.wilcoxon_signed_rank(x_big, y_big)
        self.assertEqual(w_big["method"], "asymptotic")
        self.assertLess(w_big["p_value"], 1e-4)

    def test_cliffs_delta(self) -> None:
        self.assertEqual(stats.cliffs_delta([1, 2, 3], [4, 5, 6]), {"delta": 1.0, "magnitude": "large"})
        self.assertEqual(stats.cliffs_delta([4, 5, 6], [1, 2, 3]), {"delta": -1.0, "magnitude": "large"})
        self.assertEqual(stats.cliffs_delta([1, 2, 3], [1, 2, 3]), {"delta": 0.0, "magnitude": "negligible"})

    def test_otava_record(self) -> None:
        trial = {
            "trial_id": "p00-0-js",
            "arm": "js",
            "case": "p2p_range_16m",
            "ok": True,
            "excluded": False,
            "metrics": {
                "goodput_mbps": 120.5,
                "mid80_goodput_mbps": 135.2,
                "ttfb_ms": 14.3,
                "elapsed_s": 0.14,
                "cpu_s": 0.09,
                "cpu_s_per_gib": 5.76,
                "chunk_latency_ms": {"p50": 1.1, "p95": 2.2, "p99": 3.3, "p99_9": 3.9},
            },
        }
        rec = stats.to_otava_record(
            trial,
            run_id="run-1",
            profile="nuc-smoke",
            builds={"js": {"shas": {"peartube": "abc123"}, "runtime": "bare v1.38.0"}},
            timestamp_s=1700000000,
        )
        self.assertEqual(rec["timestamp"], 1700000000)
        self.assertEqual(rec["attributes"]["arm"], "js")
        self.assertEqual(rec["attributes"]["commit"], "abc123")
        self.assertAlmostEqual(rec["metrics"]["goodput_mbps"], 120.5)
        self.assertAlmostEqual(rec["metrics"]["chunk_latency_p99_ms"], 3.3)


class TestVerifier(unittest.TestCase):
    def setUp(self) -> None:
        self.payload = hashlib.sha256(b"seed").digest() * (1024 * 32)  # 1 MiB
        self.sha256 = hashlib.sha256(self.payload).hexdigest()

        class Handler(_RangeFixtureHandler):
            payload = self.payload

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.port}/blob"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def test_positive_and_negative_controls(self) -> None:
        # Positive control
        pos = verifier.verify_http_range(
            self.url,
            start=0,
            expected_bytes=len(self.payload),
            total_size=len(self.payload),
            expected_sha256=self.sha256,
        )
        self.assertTrue(pos["ok"], pos["errors"])
        self.assertEqual(pos["proof"]["http_status"], 206)
        self.assertEqual(pos["proof"]["actual_bytes"], len(self.payload))
        self.assertEqual(pos["proof"]["actual_sha256"], self.sha256)
        self.assertEqual(
            pos["proof"]["content_range"],
            f"bytes 0-{len(self.payload) - 1}/{len(self.payload)}",
        )
        self.assertGreater(pos["metrics"]["goodput_mbps"], 0.0)
        self.assertGreater(pos["metrics"]["mid80_goodput_mbps"], 0.0)
        self.assertIsNotNone(pos["metrics"]["ttfb_ms"])
        self.assertEqual(pos["parity"]["canonical_status"], 206)

        # Negative control 1: wrong expected hash MUST be rejected specifically with sha256_mismatch
        neg_hash = verifier.run_wrong_hash_negative_control(
            self.url,
            start=0,
            expected_bytes=len(self.payload),
            total_size=len(self.payload),
            true_sha256=self.sha256,
        )
        self.assertTrue(neg_hash["rejected"])
        self.assertEqual(neg_hash["failure_code"], "sha256_mismatch")
        self.assertEqual(neg_hash["http_status"], 206)

        # Negative control 2: unreachable / offline endpoint MUST be rejected via network_error
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        closed_port = sock.getsockname()[1]
        sock.close()
        neg_off = verifier.run_seeder_offline_negative_control(
            f"http://127.0.0.1:{closed_port}/blob",
            start=0,
            expected_bytes=len(self.payload),
            total_size=len(self.payload),
            expected_sha256=self.sha256,
            timeout_s=2.0,
        )
        self.assertTrue(neg_off["rejected"])
        self.assertEqual(neg_off["failure_code"], "network_error")

    def test_wrong_hash_control_never_passes_on_network_status_truncation_or_range_hash_mismatch(self) -> None:
        # 1. Connection failure must NEVER count as wrong-hash rejection.
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        closed_port = sock.getsockname()[1]
        sock.close()
        net_res = verifier.run_wrong_hash_negative_control(
            f"http://127.0.0.1:{closed_port}/blob",
            start=0,
            expected_bytes=len(self.payload),
            total_size=len(self.payload),
            true_sha256=self.sha256,
            timeout_s=2.0,
        )
        self.assertFalse(net_res["rejected"])
        self.assertEqual(net_res["failure_code"], "network_error")

        # 2. HTTP 500 must NEVER count as wrong-hash rejection.
        class Error500Handler(_RangeFixtureHandler):
            payload = self.payload
            force_status = 500

        srv500 = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Error500Handler)
        t500 = threading.Thread(target=srv500.serve_forever, daemon=True)
        t500.start()
        try:
            err500_res = verifier.run_wrong_hash_negative_control(
                f"http://127.0.0.1:{srv500.server_address[1]}/blob",
                start=0,
                expected_bytes=len(self.payload),
                total_size=len(self.payload),
                true_sha256=self.sha256,
                timeout_s=5.0,
            )
            self.assertFalse(err500_res["rejected"])
            self.assertEqual(err500_res["failure_code"], "http_status_mismatch")
        finally:
            srv500.shutdown()
            srv500.server_close()

        # 3. Truncated body must NEVER count as wrong-hash rejection.
        class TruncHandler(_RangeFixtureHandler):
            payload = self.payload
            truncate_bytes = 1024

        srv_trunc = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TruncHandler)
        t_trunc = threading.Thread(target=srv_trunc.serve_forever, daemon=True)
        t_trunc.start()
        try:
            trunc_res = verifier.run_wrong_hash_negative_control(
                f"http://127.0.0.1:{srv_trunc.server_address[1]}/blob",
                start=0,
                expected_bytes=len(self.payload),
                total_size=len(self.payload),
                true_sha256=self.sha256,
                timeout_s=5.0,
            )
            self.assertFalse(trunc_res["rejected"])
            self.assertEqual(trunc_res["failure_code"], "byte_count_mismatch")
        finally:
            srv_trunc.shutdown()
            srv_trunc.server_close()

        # 4. Same-range hash check: requesting 256 KiB slice with full 1 MiB hash fails control;
        #    passing exact 256 KiB slice hash passes positive control and rejects mutated hash cleanly.
        slice_len = 256 * 1024
        slice_sha = hashlib.sha256(self.payload[:slice_len]).hexdigest()
        self.assertNotEqual(slice_sha, self.sha256)

        bad_slice_ctrl = verifier.run_wrong_hash_negative_control(
            self.url,
            start=0,
            expected_bytes=slice_len,
            total_size=len(self.payload),
            true_sha256=self.sha256,
        )
        self.assertFalse(bad_slice_ctrl["rejected"])
        self.assertEqual(bad_slice_ctrl["failure_code"], "actual_sha256_unexpected")

        good_slice_pos = verifier.verify_http_range(
            self.url,
            start=0,
            expected_bytes=slice_len,
            total_size=len(self.payload),
            expected_sha256=slice_sha,
        )
        self.assertTrue(good_slice_pos["ok"], good_slice_pos["errors"])

        good_slice_neg = verifier.run_wrong_hash_negative_control(
            self.url,
            start=0,
            expected_bytes=slice_len,
            total_size=len(self.payload),
            true_sha256=slice_sha,
        )
        self.assertTrue(good_slice_neg["rejected"])
        self.assertEqual(good_slice_neg["failure_code"], "sha256_mismatch")

    def test_seeder_offline_control_never_passes_on_live_206_wrong_hash(self) -> None:
        # A live endpoint serving a complete HTTP 206 must NEVER pass seeder_offline even if expected_sha256 is wrong.
        wrong_sha = verifier.flip_first_hex_nibble(self.sha256)
        res = verifier.run_seeder_offline_negative_control(
            self.url,
            start=0,
            expected_bytes=len(self.payload),
            total_size=len(self.payload),
            expected_sha256=wrong_sha,
            timeout_s=5.0,
        )
        self.assertFalse(res["rejected"])
        self.assertEqual(res["failure_code"], "offline_served_full_range_hash_mismatch")

    def test_true_first_byte_ttfb_does_not_wait_for_256k_chunk(self) -> None:
        body = self.payload[: 262_144]
        body_sha = hashlib.sha256(body).hexdigest()

        class DelayedRestHandler(_RangeFixtureHandler):
            payload = body
            delay_after_first_byte_s = 0.16

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DelayedRestHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            res = verifier.verify_http_range(
                f"http://127.0.0.1:{srv.server_address[1]}/blob",
                start=0,
                expected_bytes=len(body),
                total_size=len(body),
                expected_sha256=body_sha,
                timeout_s=10.0,
            )
            self.assertTrue(res["ok"], res["errors"])
            self.assertIsNotNone(res["metrics"]["ttfb_ms"])
            self.assertLess(res["metrics"]["ttfb_ms"], 90.0)
            self.assertGreaterEqual(res["metrics"]["elapsed_s"], 0.14)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_verifier_subprocess_cli(self) -> None:
        proc = subprocess.run(
            [
                sys.executable,
                "-m",
                "bench.lib.verifier",
                "--url",
                self.url,
                "--start",
                "0",
                "--bytes",
                str(len(self.payload)),
                "--total-size",
                str(len(self.payload)),
                "--sha256",
                self.sha256,
            ],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=20,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout.strip())
        self.assertTrue(data["ok"])
        self.assertEqual(data["proof"]["verifier_sha256"], verifier.verifier_source_sha256())


class TestHostguardAndTelemetry(unittest.TestCase):
    def test_proc_stat_ticks_and_busy_wrap(self) -> None:
        busy, idle = hostguard.proc_stat_ticks("cpu  100 10 50 800 40 0 0 0 0 0")
        self.assertEqual(busy, 160)
        self.assertEqual(idle, 840)
        # 32-bit wrap around on macOS counters
        share = hostguard.busy_between((0xFFFFFFF0, 0xFFFFFFF0), (0x00000010, 0x00000050), 1 << 32)
        self.assertAlmostEqual(share, 32 / (32 + 96), places=4)

    def test_synthetic_sysfs_governors_topology_thermal_throttles(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for cpu, core_id, gov, pkg_t, core_t in (
                (0, 0, "performance", 2, 1),
                (1, 0, "performance", 2, 0),
                (2, 1, "performance", 2, 1),
                (3, 1, "performance", 2, 0),
            ):
                base = root / f"devices/system/cpu/cpu{cpu}"
                (base / "cpufreq").mkdir(parents=True)
                (base / "cpufreq/scaling_governor").write_text(gov + "\n")
                (base / "topology").mkdir(parents=True)
                (base / "topology/physical_package_id").write_text("0\n")
                (base / "topology/core_id").write_text(f"{core_id}\n")
                (base / "thermal_throttle").mkdir(parents=True)
                (base / "thermal_throttle/package_throttle_count").write_text(f"{pkg_t}\n")
                (base / "thermal_throttle/core_throttle_count").write_text(f"{core_t}\n")
            tz = root / "class/thermal/thermal_zone0"
            tz.mkdir(parents=True)
            (tz / "type").write_text("x86_pkg_temp\n")
            (tz / "temp").write_text("54200\n")

            gov = hostguard.read_cpu_governors(str(root))
            self.assertTrue(gov["supported"])
            self.assertTrue(gov["governor_match"])
            self.assertEqual(gov["governors"], ["performance"])

            topo = hostguard.read_cpu_topology(str(root))
            self.assertEqual(topo["physical_cores"], 2)
            self.assertEqual(topo["primary_cpus"], [0, 2])

            therm = hostguard.read_package_temp_c(str(root))
            self.assertTrue(therm["supported"])
            self.assertAlmostEqual(therm["temp_c"], 54.2)

            th0 = hostguard.read_throttle_counts(str(root))
            self.assertEqual(th0, {"supported": True, "package": 2, "core": 2})
            # Bump package throttle count on cpu0
            (root / "devices/system/cpu/cpu0/thermal_throttle/package_throttle_count").write_text("4\n")
            th1 = hostguard.read_throttle_counts(str(root))
            self.assertEqual(hostguard.throttle_delta(th0, th1), {"supported": True, "package": 2, "core": 0})

            # Pair temperature match gate
            self.assertEqual(hostguard.pair_temp_matched(54.0, 56.5, 3.0), (True, 2.5))
            self.assertEqual(hostguard.pair_temp_matched(54.0, 58.1, 3.0), (False, 4.1))

            # Mismatched governor detected
            (root / "devices/system/cpu/cpu3/cpufreq/scaling_governor").write_text("powersave\n")
            gov_bad = hostguard.read_cpu_governors(str(root))
            self.assertFalse(gov_bad["governor_match"])

    def test_synthetic_procfs_tree_telemetry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            proc = Path(tmp)
            # Parent PID 100 with child worker 101 and excluded verifier 200
            for pid, ppid, ut, st, threads, rss, pss_kb, pd_kb, fds, children in (
                (100, 1, 250, 50, 4, 1000, 8192, 4096, 12, "101 200"),
                (101, 100, 100, 20, 2, 500, 2048, 1024, 5, ""),
                (200, 100, 999, 999, 8, 9000, 50000, 50000, 99, ""),
            ):
                pdir = proc / str(pid)
                (pdir / "task" / str(pid)).mkdir(parents=True)
                (pdir / "task" / str(pid) / "children").write_text(children)
                # Fields after "(comm) ": state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime priority nice num_threads itreal starttime vsize rss
                stat_tail = f"S {ppid} 1 1 0 0 0 0 0 0 0 {ut} {st} 0 0 20 0 {threads} 0 100 100000 {rss}"
                (pdir / "stat").write_text(f"{pid} (bare worker) {stat_tail}\n")
                (pdir / "smaps_rollup").write_text(
                    f"Rss: {pss_kb + 1024} kB\nPss: {pss_kb} kB\nPrivate_Dirty: {pd_kb} kB\n"
                )
                fd_dir = pdir / "fd"
                fd_dir.mkdir()
                for i in range(fds):
                    (fd_dir / str(i)).write_text("")

            snap = telemetry.sample_process_tree(
                100,
                exclude_pids={200},
                proc_root=str(proc),
                ticks_per_second=100,
                page_size=4096,
            )
            assert snap is not None
            self.assertEqual(snap["pids"], [100, 101])
            self.assertAlmostEqual(snap["cpu_s"], (250 + 50 + 100 + 20) / 100.0)
            self.assertEqual(snap["threads"], 6)
            self.assertEqual(snap["fd_count"], 17)
            self.assertEqual(snap["pss_bytes"], (8192 + 2048) * 1024)
            self.assertEqual(snap["private_dirty_bytes"], (4096 + 1024) * 1024)

            # Partial FD tree (child PID 101 loses its fd/ directory) MUST return fd_count=None.
            shutil.rmtree(proc / "101" / "fd")
            snap_partial = telemetry.sample_process_tree(
                100,
                exclude_pids={200},
                proc_root=str(proc),
                ticks_per_second=100,
                page_size=4096,
            )
            assert snap_partial is not None
            self.assertEqual(snap_partial["pids"], [100, 101])
            self.assertIsNone(snap_partial["fd_count"])

            # Missing stat on a discovered child PID MUST fail closed (return None, never partial FDs).
            (proc / "101" / "fd").mkdir()
            (proc / "101" / "stat").unlink()
            snap_stat_missing = telemetry.sample_process_tree(
                100,
                exclude_pids={200},
                proc_root=str(proc),
                ticks_per_second=100,
                page_size=4096,
            )
            self.assertIsNone(snap_stat_missing)

    def test_process_tree_sampler_requires_both_start_and_end_snapshots(self) -> None:
        s1 = {
            "ts": 1.0,
            "pids": [100],
            "user_s": 0.5,
            "system_s": 0.1,
            "cpu_s": 0.6,
            "rss_bytes": 4096,
            "pss_bytes": 4096,
            "private_dirty_bytes": 2048,
            "threads": 2,
            "fd_count": 10,
        }
        s2 = dict(s1, ts=2.0, cpu_s=1.2, fd_count=11)

        # Missing end endpoint (process died before stop) MUST NOT reuse start as end.
        sampler_no_end = telemetry.ProcessTreeSampler(100, interval_s=10.0)
        with mock.patch.object(telemetry, "sample_process_tree", side_effect=[s1, None]):
            sampler_no_end.start()
            summary = sampler_no_end.stop()
        self.assertFalse(summary["endpoints_complete"])
        self.assertIsNone(summary["fd_delta"])
        self.assertIsNone(summary["cpu_s_delta"])

        # Missing start endpoint (even with mid-run + end samples) MUST NOT fabricate deltas.
        sampler_no_start = telemetry.ProcessTreeSampler(100, interval_s=10.0)
        with mock.patch.object(telemetry, "sample_process_tree", side_effect=[None, s2]):
            sampler_no_start.start()
            sampler_no_start.samples.append(s1)
            summary2 = sampler_no_start.stop()
        self.assertFalse(summary2["endpoints_complete"])
        self.assertIsNone(summary2["fd_delta"])
        self.assertIsNone(summary2["cpu_s_delta"])


class TestSchemaAndVerify(unittest.TestCase):
    def _make_valid_record(self, pairs: int = 6) -> dict[str, Any]:
        seed = 2026
        order = stats.generate_abba_plan(pairs=pairs, seed=seed, arms=("js", "rust"))
        plan: dict[str, Any] = {
            "seed": seed,
            "pairs": pairs,
            "order": order,
            "warmups": 0,
            "cases": ["p2p_range_16m"],
            "exclusion_rules": {
                "drop_silently": False,
                "max_busy": 0.15,
                "max_load_per_core": 0.5,
                "max_start_temp_c": 75.0,
                "max_pair_temp_delta_c": 3.0,
                "max_throttle_delta": 0,
                "max_fd_leak": 2,
            },
        }
        plan["sha256"] = stats.plan_sha256(plan)

        fixture_sha = "a" * 64
        v_sha = verifier.verifier_source_sha256()
        trials: list[dict[str, Any]] = []
        for block in order:
            p_idx = block["pair_index"]
            for pos, arm in enumerate(block["arms"]):
                gp = (210.0 + p_idx) if arm == "rust" else (110.0 + p_idx)
                ttfb = 12.0 if arm == "rust" else 22.0
                elapsed = 16.777216 / gp
                trials.append({
                    "trial_id": f"p{p_idx:02d}-{pos}-{arm}",
                    "pair_index": p_idx,
                    "order_in_pair": pos,
                    "arm": arm,
                    "case": "p2p_range_16m",
                    "warmup": False,
                    "started_utc": "2026-12-11T16:00:00+00:00",
                    "ok": True,
                    "excluded": False,
                    "exclusion_reason": None,
                    "host_pre": {
                        "busy": 0.02,
                        "load1": 0.4,
                        "cores": 12,
                        "governor": {"supported": True, "governors": ["performance"], "governor_match": True},
                        "quiet": True,
                    },
                    "host_post": {"busy": 0.04, "load1": 0.5, "cores": 12, "quiet": True},
                    "thermal_c_start": 51.0 + (0.5 if pos == 1 else 0.0),
                    "thermal_c_end": 53.0,
                    "throttle_delta": {"supported": True, "package": 0, "core": 0},
                    "metrics": {
                        "ttfb_ms": ttfb,
                        "elapsed_s": elapsed,
                        "goodput_mbps": gp,
                        "mid80_goodput_mbps": gp * 1.05,
                        "bytes": 16_777_216,
                        "cpu_s": 0.15 if arm == "rust" else 0.35,
                        "cpu_s_per_gib": 9.6 if arm == "rust" else 22.4,
                        "pss_bytes": 40_000_000,
                        "private_dirty_bytes": 32_000_000,
                        "rss_bytes": 45_000_000,
                        "fd_start": 18,
                        "fd_end": 18,
                        "fd_delta": 0,
                        "threads_peak": 6,
                        "chunk_latency_ms": {"p50": 1.0, "p95": 2.0, "p99": 3.0, "p99_9": 3.5},
                    },
                    "proof": {
                        "verifier_sha256": v_sha,
                        "http_status": 206,
                        "content_range": "bytes 0-16777215/16777216",
                        "expected_content_range": "bytes 0-16777215/16777216",
                        "expected_bytes": 16_777_216,
                        "actual_bytes": 16_777_216,
                        "expected_sha256": fixture_sha,
                        "actual_sha256": fixture_sha,
                        "peer_rx_delta_bytes": 17_200_000,
                        "positive_control_ok": True,
                        "negative_controls": {
                            "seeder_offline_rejected": True,
                            "wrong_hash_rejected": True,
                        },
                    },
                    "parity": {
                        "canonical_status": 206,
                        "canonical_range": "bytes 0-16777215/16777216",
                        "canonical_headers": {
                            "accept-ranges": "bytes",
                            "content-length": "16777216",
                            "content-range": "bytes 0-16777215/16777216",
                            "content-type": "application/octet-stream",
                        },
                        "fd_leak_ok": True,
                        "silent_drop_ok": True,
                    },
                    "errors": [],
                    "artifacts": [],
                })

        record: dict[str, Any] = {
            "schema_version": 1,
            "run_id": "test-run-01",
            "created_utc": "2026-12-11T16:00:00+00:00",
            "profile": "nuc-full",
            "outcome": "passed",
            "plan": plan,
            "builds": {
                "js": {
                    "present": True,
                    "shas": {"peartube": "1111111"},
                    "dirty": False,
                    "lock_sha256": "b" * 64,
                    "runtime": "bare v1.38.0",
                    "toolchain": "10.0.0",
                    "build_argv": ["bare", "bench/adapters/bare_receiver.mjs"],
                    "features": ["worklet"],
                    "artifact_sha256": "c" * 64,
                },
                "rust": {
                    "present": True,
                    "shas": {"peartube_native": "2222222"},
                    "dirty": False,
                    "lock_sha256": "d" * 64,
                    "runtime": "native-rust-release",
                    "toolchain": "rustc 1.88.0",
                    "build_argv": ["cargo", "build", "--release"],
                    "features": ["release"],
                    "artifact_sha256": "e" * 64,
                },
            },
            "target": {
                "host": "bench-host",
                "kernel": "Linux 7.3.4 x86_64",
                "cpu": {
                    "model": "Test CPU",
                    "logical_cores": 12,
                    "physical_cores": 6,
                    "governors": ["performance"],
                    "governor_match": True,
                },
                "ram_bytes": 32_000_000_000,
                "filesystem": "btrfs",
                "affinity": {"enabled": True, "cpus": [0, 2, 4, 6], "command_prefix": ["taskset", "-c", "0,2,4,6"]},
                "network": {"mode": "loopback", "profile": None},
                "thermal_policy": {
                    "max_start_temp_c": 75.0,
                    "max_pair_temp_delta_c": 3.0,
                    "require_zero_throttle": True,
                },
                "telemetry_artifact": None,
            },
            "fixtures": [
                {
                    "id": "deterministic-16m",
                    "bytes": 16_777_216,
                    "sha256": fixture_sha,
                    "seed": seed,
                    "generator": "sha256-ctr-v1",
                    "path": "/tmp/fixture.bin",
                }
            ],
            "trials": trials,
            "summary": [],
            "artifacts": [],
        }
        record["summary"] = schema_check.compute_summary(record, bootstrap_resamples=1000)
        return record

    def test_schema_file_matches_required_keys(self) -> None:
        schema = json.loads((REPO_ROOT / "bench/schema/BENCH.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["properties"]["schema_version"]["const"], 1)
        self.assertEqual(set(schema["required"]), set(schema_check.REQUIRED_TOP_LEVEL))

    def test_valid_full_record_passes_all_7_gates(self) -> None:
        rec = self._make_valid_record(pairs=6)
        audit = schema_check.verify_bench_record(rec, bootstrap_resamples=1000)
        self.assertTrue(audit["ok"], audit["errors"])
        self.assertTrue(all(audit["gates"].values()))

    def test_tamper_rejections(self) -> None:
        resamples = 1000
        base = self._make_valid_record(pairs=6)
        # Positive control: unmodified record MUST pass with the exact same resample count.
        base_audit = schema_check.verify_bench_record(base, bootstrap_resamples=resamples)
        self.assertTrue(base_audit["ok"], base_audit["errors"])

        # 1. Tampered plan.sha256
        r = copy.deepcopy(base)
        r["plan"]["sha256"] = "0" * 64
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertTrue(any("plan.sha256 mismatch" in e for e in audit["errors"]), audit["errors"])

        # 2. Tampered summary median
        r = copy.deepcopy(base)
        r["summary"][0]["rust_stats"]["median"] = 9999.0
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertTrue(any("rust_stats.median" in e for e in audit["errors"]), audit["errors"])

        # 3. Node-as-Bare cheating
        r = copy.deepcopy(base)
        r["builds"]["js"]["runtime"] = "node v22.11.0"
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["fair_parity"])
        self.assertTrue(any("fair_parity" in e for e in audit["errors"]), audit["errors"])

        # 4. Thermal throttle delta > 0
        r = copy.deepcopy(base)
        r["trials"][0]["throttle_delta"]["package"] = 1
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["caps_and_throttling"])
        self.assertTrue(any("throttle delta" in e for e in audit["errors"]), audit["errors"])

        # 5. Pair start temp delta > 3C
        r = copy.deepcopy(base)
        r["trials"][1]["thermal_c_start"] = 58.0
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["caps_and_throttling"])
        self.assertTrue(any("temp spread" in e for e in audit["errors"]), audit["errors"])

        # 6. Dropped trial (silent drop)
        r = copy.deepcopy(base)
        r["trials"].pop()
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertTrue(any("observed trial order" in e for e in audit["errors"]), audit["errors"])

        # 7. Missing negative control
        r = copy.deepcopy(base)
        r["trials"][0]["proof"]["negative_controls"]["seeder_offline_rejected"] = False
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["work_executed_proof"])
        self.assertTrue(any("seeder_offline_rejected" in e for e in audit["errors"]), audit["errors"])

        # 8. Zero peer_rx_delta_bytes (cached / no P2P work)
        r = copy.deepcopy(base)
        r["trials"][0]["proof"]["peer_rx_delta_bytes"] = 0
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["end_to_end_relevance"])
        self.assertTrue(any("peer_rx_delta_bytes" in e for e in audit["errors"]), audit["errors"])

        # 9. Differential parity mismatch (must fail specifically on parity, not resample drift)
        r = copy.deepcopy(base)
        r["trials"][0]["parity"]["canonical_headers"]["content-type"] = "text/plain"
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertTrue(
            any("canonical_headers" in e and "parity[p2p_range_16m]" in e for e in audit["errors"]),
            audit["errors"],
        )

        # 10. Fewer than 6 pairs rejected in strict nuc-full
        small = self._make_valid_record(pairs=4)
        audit = schema_check.verify_bench_record(small, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["statistical_rigor"])
        self.assertTrue(any("valid pairs 4 < 6" in e for e in audit["errors"]), audit["errors"])

    def test_strict_schema_proof_order_metric_and_empty_cases_gates(self) -> None:
        resamples = 1000
        base = self._make_valid_record(pairs=6)

        # 1. Self-consistent spoofed proof expectations disagreeing with fixtures[0] MUST fail.
        spoof = copy.deepcopy(base)
        t0 = spoof["trials"][0]
        t0["metrics"]["bytes"] = 1024
        t0["proof"]["expected_bytes"] = 1024
        t0["proof"]["actual_bytes"] = 1024
        t0["proof"]["expected_content_range"] = "bytes 0-1023/1024"
        t0["proof"]["content_range"] = "bytes 0-1023/1024"
        t0["proof"]["expected_sha256"] = "f" * 64
        t0["proof"]["actual_sha256"] = "f" * 64
        t0["parity"]["canonical_range"] = "bytes 0-1023/1024"
        spoof["summary"] = schema_check.compute_summary(spoof, bootstrap_resamples=resamples)
        audit = schema_check.verify_bench_record(spoof, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["work_executed_proof"])
        self.assertTrue(any("!= fixture bytes" in e for e in audit["errors"]), audit["errors"])
        self.assertTrue(any("!= fixture sha256" in e for e in audit["errors"]), audit["errors"])

        # 2. Reordered execution (all js first, all rust second) MUST fail observed order check.
        reordered = copy.deepcopy(base)
        reordered["trials"] = (
            [t for t in reordered["trials"] if t["arm"] == "js"]
            + [t for t in reordered["trials"] if t["arm"] == "rust"]
        )
        reordered["summary"] = schema_check.compute_summary(reordered, bootstrap_resamples=resamples)
        audit = schema_check.verify_bench_record(reordered, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertFalse(audit["gates"]["statistical_rigor"])

        # 3. Swapping order_in_pair within a pair (disagreeing with plan AB/BA) MUST fail.
        swapped = copy.deepcopy(base)
        swapped["trials"][0]["order_in_pair"], swapped["trials"][1]["order_in_pair"] = 1, 0
        swapped["summary"] = schema_check.compute_summary(swapped, bootstrap_resamples=resamples)
        audit = schema_check.verify_bench_record(swapped, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertFalse(audit["gates"]["statistical_rigor"])

        # 4. Non-monotonic started_utc timestamps MUST fail zero_silent_errors.
        bad_ts = copy.deepcopy(base)
        bad_ts["trials"][0]["started_utc"] = "2026-12-11T16:05:00+00:00"
        bad_ts["trials"][1]["started_utc"] = "2026-12-11T16:04:00+00:00"
        bad_ts["summary"] = schema_check.compute_summary(bad_ts, bootstrap_resamples=resamples)
        audit = schema_check.verify_bench_record(bad_ts, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertTrue(any("precedes prior trial" in e for e in audit["errors"]), audit["errors"])

        # 5. Missing per-pair metric (cpu_s_per_gib=None on 1 of 6 pairs) MUST fail statistical_rigor
        #    and report truthful per-metric pairs_valid == 5.
        missing_metric = copy.deepcopy(base)
        missing_metric["trials"][0]["metrics"]["cpu_s_per_gib"] = None
        missing_metric["summary"] = schema_check.compute_summary(
            missing_metric, bootstrap_resamples=resamples
        )
        cpu_row = next(r for r in missing_metric["summary"] if r["metric"] == "cpu_s_per_gib")
        self.assertEqual(cpu_row["pairs_valid"], 5)
        audit = schema_check.verify_bench_record(missing_metric, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["statistical_rigor"])
        self.assertTrue(
            any("metric cpu_s_per_gib has only 5 complete positive pairs" in e for e in audit["errors"]),
            audit["errors"],
        )

        # 6. Empty plan.cases MUST be rejected even with matching plan.sha256 and empty summary.
        empty_cases = copy.deepcopy(base)
        empty_cases["plan"]["cases"] = []
        empty_cases["plan"]["sha256"] = stats.plan_sha256(empty_cases["plan"])
        empty_cases["summary"] = []
        audit = schema_check.verify_bench_record(empty_cases, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertTrue(any("plan.cases" in e for e in audit["errors"]), audit["errors"])

        # 7. Missing FD telemetry MUST fail even if parity.fd_leak_ok self-reports True.
        missing_fd = copy.deepcopy(base)
        missing_fd["trials"][0]["metrics"]["fd_end"] = None
        missing_fd["trials"][0]["metrics"]["fd_delta"] = None
        missing_fd["trials"][0]["parity"]["fd_leak_ok"] = True
        missing_fd["summary"] = schema_check.compute_summary(missing_fd, bootstrap_resamples=resamples)
        audit = schema_check.verify_bench_record(missing_fd, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertTrue(any("missing integer FD telemetry" in e for e in audit["errors"]), audit["errors"])

        # 8. Inconsistent FD delta (fd_start=10, fd_end=25, fd_delta=0) MUST fail.
        bad_fd_delta = copy.deepcopy(base)
        bad_fd_delta["trials"][0]["metrics"]["fd_start"] = 10
        bad_fd_delta["trials"][0]["metrics"]["fd_end"] = 25
        bad_fd_delta["trials"][0]["metrics"]["fd_delta"] = 0
        bad_fd_delta["summary"] = schema_check.compute_summary(
            bad_fd_delta, bootstrap_resamples=resamples
        )
        audit = schema_check.verify_bench_record(bad_fd_delta, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertTrue(any("inconsistent fd_delta" in e for e in audit["errors"]), audit["errors"])

        # 9. Unbalanced pair set (6 balanced AB/BA pairs + 7th JS-only slot) MUST fail statistical_rigor.
        unbalanced = copy.deepcopy(base)
        unbalanced["plan"]["pairs"] = 7
        unbalanced["plan"]["order"].append({"pair_index": 6, "arms": ["js"]})
        unbalanced["plan"]["sha256"] = stats.plan_sha256(unbalanced["plan"])
        extra_js = copy.deepcopy(next(t for t in unbalanced["trials"] if t["arm"] == "js"))
        extra_js["trial_id"] = "p06-0-js"
        extra_js["pair_index"] = 6
        extra_js["order_in_pair"] = 0
        unbalanced["trials"].append(extra_js)
        unbalanced["summary"] = schema_check.compute_summary(unbalanced, bootstrap_resamples=resamples)
        audit = schema_check.verify_bench_record(unbalanced, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["statistical_rigor"])
        self.assertTrue(
            any("unbalanced or unpaired trial slots" in e for e in audit["errors"]),
            audit["errors"],
        )

        # 10. Missing fixture metadata (id / seed / generator / path) MUST be rejected.
        for field_name, bad_val in (
            ("id", ""),
            ("seed", None),
            ("generator", ""),
            ("path", ""),
        ):
            bad_fx = copy.deepcopy(base)
            bad_fx["fixtures"][0][field_name] = bad_val
            audit = schema_check.verify_bench_record(bad_fx, bootstrap_resamples=resamples)
            self.assertFalse(audit["ok"])
            self.assertTrue(
                any(f"fixtures[0].{field_name}" in e for e in audit["errors"]),
                audit["errors"],
            )

        # 11. Failed warmup trial MUST fail verification (zero_silent_errors).
        bad_warmup = copy.deepcopy(base)
        bad_warmup["plan"]["warmups"] = 1
        bad_warmup["plan"]["sha256"] = stats.plan_sha256(bad_warmup["plan"])
        w_js = copy.deepcopy(next(t for t in bad_warmup["trials"] if t["arm"] == "js"))
        w_js["trial_id"] = "warmup-0-js"
        w_js["pair_index"] = 0
        w_js["order_in_pair"] = 0
        w_js["warmup"] = True
        w_js["ok"] = False
        w_js["errors"] = ["receiver_nonzero_exit: rc=3"]
        w_rust = copy.deepcopy(next(t for t in bad_warmup["trials"] if t["arm"] == "rust"))
        w_rust["trial_id"] = "warmup-0-rust"
        w_rust["pair_index"] = 0
        w_rust["order_in_pair"] = 1
        w_rust["warmup"] = True
        bad_warmup["trials"] = [w_js, w_rust] + bad_warmup["trials"]
        bad_warmup["summary"] = schema_check.compute_summary(bad_warmup, bootstrap_resamples=resamples)
        audit = schema_check.verify_bench_record(bad_warmup, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertTrue(any("warmup trial warmup-0-js" in e for e in audit["errors"]), audit["errors"])

        # 12. Record with outcome='failed' (e.g., failed seeder teardown) MUST fail verify.
        failed_outcome = copy.deepcopy(base)
        failed_outcome["outcome"] = "failed"
        failed_outcome["summary"] = schema_check.compute_summary(
            failed_outcome, bootstrap_resamples=resamples
        )
        audit = schema_check.verify_bench_record(failed_outcome, bootstrap_resamples=resamples)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])
        self.assertTrue(
            any("record outcome is 'failed'" in e for e in audit["errors"]),
            audit["errors"],
        )


class TestNetlabAndBareGuard(unittest.TestCase):
    def test_netlab_profiles_and_nat_modes(self) -> None:
        for name in ("clean_wan", "bursty_wireless", "4g_capped", "wifi_cell_handoff"):
            plan = netlab.build_profile_plan(name)
            self.assertEqual(plan["profile"], name)
            self.assertEqual(plan["subnet_rfc2544"], "198.18.0.0/24")
            self.assertIn("table ip pt_netlab", plan["nftables_ruleset"])
            tc_flat = " ".join(" ".join(c) for c in plan["tc_downlink"])
            self.assertIn("tbf", tc_flat)
            if name in ("bursty_wireless", "4g_capped", "wifi_cell_handoff"):
                self.assertIn("gemodel", tc_flat)
            if name == "wifi_cell_handoff":
                self.assertIsNotNone(plan["handoff"])
                self.assertTrue(plan["handoff"]["rebind_udp_ports"])

        for nat_mode, marker in (
            ("full_cone", "udp dport 1024-65535 accept"),
            ("address_restricted", "masquerade persistent"),
            ("symmetric", "masquerade fully-random"),
        ):
            rules = netlab.build_nftables_ruleset(nat_mode)
            self.assertIn(marker, rules)

    def test_bare_adapter_refuses_nodejs(self) -> None:
        node_bin = shutil.which("node")
        if not node_bin:
            self.skipTest("node not on PATH")
        # Pass a real config file so missing CLI config can never mask the Node.js refusal guard.
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "serve_cfg.json"
            cfg_path.write_text(
                json.dumps({"host": "127.0.0.1", "peers": [], "entry": {}}),
                encoding="utf-8",
            )
            proc = subprocess.run(
                [node_bin, str(p2p_range_16m.BARE_ADAPTER), "serve", str(cfg_path)],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=10,
            )
        stderr_lower = proc.stderr.lower()
        self.assertEqual(proc.returncode, 2, f"expected exit code 2 under Node.js, got {proc.returncode}: {proc.stderr}")
        self.assertNotIn("usage:", stderr_lower, f"missing-config usage masked guard: {proc.stderr}")
        self.assertNotIn("err_module_not_found", stderr_lower, f"ESM import error masked guard: {proc.stderr}")
        self.assertIn("must run on the pinned bare runtime", stderr_lower)

    @unittest.skipUnless(sys.platform == "linux", "Bare loopback smoke runs on Linux")
    def test_bare_direct_peer_serves_uncached_range(self) -> None:
        bare = REPO_ROOT / "node_modules" / ".bin" / "bare"
        if not bare.is_file():
            self.skipTest("repository Bare runtime not installed")
        with tempfile.TemporaryDirectory() as tmp:
            fixture = p2p_range_16m.generate_deterministic_fixture(
                Path(tmp) / "fixture.bin", size_bytes=2 * 1024 * 1024
            )
            controls = p2p_range_16m.run_negative_controls(fixture=fixture, bare_bin=bare)
        self.assertTrue(controls["controls_teardown_ok"], controls["control_errors"])
        self.assertTrue(controls["positive_control_ok"], controls["positive_control"]["errors"])
        self.assertTrue(controls["wrong_hash_rejected"], controls["wrong_hash"])
        self.assertTrue(controls["seeder_offline_rejected"], controls["seeder_offline"])

    def test_deterministic_fixture_generator_and_range_sha256(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "a.bin"
            p2 = Path(tmp) / "b.bin"
            f1 = p2p_range_16m.generate_deterministic_fixture(p1, size_bytes=128 * 1024, seed=99)
            f2 = p2p_range_16m.generate_deterministic_fixture(p2, size_bytes=128 * 1024, seed=99)
            self.assertEqual(f1["sha256"], f2["sha256"])
            raw = p1.read_bytes()
            self.assertEqual(raw, p2.read_bytes())

            sub_sha = p2p_range_16m.file_range_sha256(p1, 0, 64 * 1024)
            self.assertEqual(sub_sha, hashlib.sha256(raw[: 64 * 1024]).hexdigest())
            self.assertNotEqual(sub_sha, f1["sha256"])


class TestCliSubcommands(unittest.TestCase):
    def test_cli_prepare_and_verify_subcommands(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            # Minimal executable stub pretending to be a pinned Bare binary for `prepare` metadata check.
            fake_bare = tmp_path / "bare"
            fake_bare.write_text("#!/bin/sh\necho 'v1.38.0'\n", encoding="utf-8")
            fake_bare.chmod(0o755)
            out_dir = tmp_path / "run-out"

            prep = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "bench" / "run.py"),
                    "prepare",
                    "--out",
                    str(out_dir),
                    "--profile",
                    "nuc-smoke",
                    "--arms",
                    "js",
                    "--pairs",
                    "1",
                    "--warmups",
                    "0",
                    "--fixture-bytes",
                    str(64 * 1024),
                    "--bare-bin",
                    str(fake_bare),
                    "--preflight-window",
                    "0.05",
                ],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(prep.returncode, 0, prep.stderr)
            prep_evt = json.loads(prep.stdout.strip().splitlines()[-1])
            self.assertEqual(prep_evt["event"], "prepared")
            self.assertTrue((out_dir / "plan.json").is_file())
            self.assertEqual(len(prep_evt["plan_sha256"]), 64)

            # Verify valid record via CLI returns 0; tampered record returns 1.
            rec = TestSchemaAndVerify()._make_valid_record(pairs=6)
            valid_path = tmp_path / "valid.json"
            valid_path.write_text(json.dumps(rec), encoding="utf-8")
            ver_ok = subprocess.run(
                [sys.executable, str(REPO_ROOT / "bench" / "run.py"), "verify", str(valid_path), "--resamples", "1000"],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(ver_ok.returncode, 0, ver_ok.stdout + ver_ok.stderr)
            self.assertTrue(json.loads(ver_ok.stdout)["ok"])

            rec["trials"][0]["proof"]["http_status"] = 200
            bad_path = tmp_path / "bad.json"
            bad_path.write_text(json.dumps(rec), encoding="utf-8")
            ver_bad = subprocess.run(
                [sys.executable, str(REPO_ROOT / "bench" / "run.py"), "verify", str(bad_path), "--resamples", "1000"],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(ver_bad.returncode, 1)
            self.assertFalse(json.loads(ver_bad.stdout)["ok"])

    def test_prepare_and_run_digest_binding_rejects_replacement_binaries_and_fixtures(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_bare = tmp_path / "bare"
            fake_bare.write_text("#!/bin/sh\necho 'v1.38.0'\n", encoding="utf-8")
            fake_bare.chmod(0o755)

            release_dir = tmp_path / "target" / "release"
            release_dir.mkdir(parents=True)
            fake_rust = release_dir / "serve_ab"
            fake_rust.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            fake_rust.chmod(0o755)

            fake_seed = release_dir / "seed_ab"
            fake_seed.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            fake_seed.chmod(0o755)

            out_dir = tmp_path / "run-out"
            prep = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "bench" / "run.py"),
                    "prepare",
                    "--out",
                    str(out_dir),
                    "--profile",
                    "nuc-smoke",
                    "--arms",
                    "js,rust",
                    "--pairs",
                    "1",
                    "--warmups",
                    "0",
                    "--fixture-bytes",
                    str(64 * 1024),
                    "--bare-bin",
                    str(fake_bare),
                    "--rust-serve-bin",
                    str(fake_rust),
                    "--rust-seed-bin",
                    str(fake_seed),
                    "--preflight-window",
                    "0.05",
                ],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(prep.returncode, 0, prep.stderr)
            prepared = json.loads((out_dir / "plan.json").read_text(encoding="utf-8"))
            digests = prepared["digests"]
            self.assertEqual(len(digests["bare_bin_sha256"]), 64)
            self.assertEqual(len(digests["bare_adapter_sha256"]), 64)
            self.assertEqual(len(digests["rust_serve_bin_sha256"]), 64)
            self.assertEqual(len(digests["rust_seed_bin_sha256"]), 64)

            # Positive control: untouched prepared binaries & fixture verify cleanly.
            verified = bench_run.verify_prepared_digests(prepared)
            self.assertEqual(verified["rust_serve_bin"], fake_rust.resolve())

            # Replacement Rust binary passed via override MUST fail digest check.
            replacement_rust = tmp_path / "replacement_rust"
            replacement_rust.write_text("#!/bin/sh\necho fake\n", encoding="utf-8")
            replacement_rust.chmod(0o755)
            with self.assertRaises(bench_run.DigestMismatchError):
                bench_run.verify_prepared_digests(prepared, rust_serve_bin=str(replacement_rust))

            run_bad = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "bench" / "run.py"),
                    "run",
                    "--out",
                    str(out_dir),
                    "--rust-serve-bin",
                    str(replacement_rust),
                ],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(run_bad.returncode, 2)
            self.assertIn("rust_serve_bin SHA-256 mismatch", run_bad.stderr)

            # In-place mutation of fixture payload on disk MUST fail digest check.
            fx_path = Path(prepared["fixtures"][0]["path"])
            orig_bytes = fx_path.read_bytes()
            fx_path.write_bytes(b"\x00" + orig_bytes[1:])
            try:
                with self.assertRaises(bench_run.DigestMismatchError):
                    bench_run.verify_prepared_digests(prepared)
            finally:
                fx_path.write_bytes(orig_bytes)

            # Preparing Rust arm with a debug binary path MUST be refused.
            debug_dir = tmp_path / "target" / "debug"
            debug_dir.mkdir(parents=True)
            debug_rust = debug_dir / "serve_ab"
            debug_rust.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            debug_rust.chmod(0o755)
            prep_dbg = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "bench" / "run.py"),
                    "prepare",
                    "--out",
                    str(tmp_path / "dbg-out"),
                    "--profile",
                    "nuc-smoke",
                    "--arms",
                    "rust",
                    "--pairs",
                    "1",
                    "--warmups",
                    "0",
                    "--fixture-bytes",
                    str(64 * 1024),
                    "--bare-bin",
                    str(fake_bare),
                    "--rust-serve-bin",
                    str(debug_rust),
                    "--preflight-window",
                    "0.05",
                ],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertNotEqual(prep_dbg.returncode, 0)
            self.assertIn("debug", prep_dbg.stderr.lower())

            # Rust-only prepare MUST still require and bind Bare digest for mandatory controls,
            # isolated from any installed repo node_modules/.bin/bare and PATH.
            empty_repo = tmp_path / "empty-repo"
            empty_repo.mkdir()
            with (
                mock.patch.object(p2p_range_16m, "REPO_ROOT", empty_repo),
                mock.patch.dict(os.environ, {"PATH": "", "PEARTUBE_BARE_BIN": ""}),
                mock.patch.object(shutil, "which", return_value=None),
            ):
                with self.assertRaises(SystemExit) as cm:
                    bench_run.main([
                        "prepare",
                        "--out",
                        str(tmp_path / "rust-only-nobare"),
                        "--profile",
                        "nuc-smoke",
                        "--arms",
                        "rust",
                        "--pairs",
                        "1",
                        "--warmups",
                        "0",
                        "--fixture-bytes",
                        str(64 * 1024),
                        "--rust-serve-bin",
                        str(fake_rust),
                        "--preflight-window",
                        "0.05",
                    ])
            self.assertIn("pinned bare binary is required", str(cm.exception).lower())

            # Positive check: an installed node_modules/.bin/bare under a repo root IS resolved,
            # confirming the negative check above truly isolated repo_root.
            installed_repo = tmp_path / "installed-repo"
            installed_bare = installed_repo / "node_modules" / ".bin" / "bare"
            installed_bare.parent.mkdir(parents=True)
            installed_bare.write_text("#!/bin/sh\necho 'v1.38.0'\n", encoding="utf-8")
            installed_bare.chmod(0o755)
            with (
                mock.patch.object(p2p_range_16m, "REPO_ROOT", installed_repo),
                mock.patch.dict(os.environ, {"PATH": "", "PEARTUBE_BARE_BIN": ""}),
                mock.patch.object(shutil, "which", return_value=None),
            ):
                self.assertEqual(p2p_range_16m.resolve_bare_binary(), installed_bare.resolve())

            rust_only_out = tmp_path / "rust-only-ok"
            prep_rust_only = subprocess.run(
                [
                    sys.executable,
                    str(REPO_ROOT / "bench" / "run.py"),
                    "prepare",
                    "--out",
                    str(rust_only_out),
                    "--profile",
                    "nuc-smoke",
                    "--arms",
                    "rust",
                    "--pairs",
                    "1",
                    "--warmups",
                    "0",
                    "--fixture-bytes",
                    str(64 * 1024),
                    "--bare-bin",
                    str(fake_bare),
                    "--rust-serve-bin",
                    str(fake_rust),
                    "--preflight-window",
                    "0.05",
                ],
                cwd=str(REPO_ROOT),
                capture_output=True,
                text=True,
                timeout=20,
            )
            self.assertEqual(prep_rust_only.returncode, 0, prep_rust_only.stderr)
            rust_only_plan = json.loads((rust_only_out / "plan.json").read_text(encoding="utf-8"))
            self.assertFalse(rust_only_plan["builds"]["js"]["present"])
            self.assertEqual(len(rust_only_plan["digests"]["bare_bin_sha256"]), 64)
            # Clearing bare_bin_sha256 on a Rust-only plan MUST be rejected before run.
            rust_only_missing_bare = copy.deepcopy(rust_only_plan)
            rust_only_missing_bare["digests"]["bare_bin_sha256"] = None
            with self.assertRaises(bench_run.DigestMismatchError):
                bench_run.verify_prepared_digests(rust_only_missing_bare)


class TestTrialFailClosedAndAbortPersistence(unittest.TestCase):
    def _write_fake_receiver_script(self, script_path: Path, fixture_path: Path, exit_code: int, *, emit_final: bool = True, leak_storage: bool = False) -> None:
        script = f"""#!{sys.executable}
import http.server, json, os, shutil, sys, tempfile, threading
from pathlib import Path

payload = Path({str(fixture_path)!r}).read_bytes()
storage = tempfile.mkdtemp(prefix="pt-test-recv-")

class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return
    def do_GET(self):
        total = len(payload)
        raw_range = self.headers.get("Range", "")
        s, e = raw_range[6:].split("-", 1)
        start = int(s)
        end = int(e) if e else total - 1
        chunk = payload[start:end + 1]
        self.send_response(206)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Range", f"bytes {{start}}-{{end}}/{{total}}")
        self.send_header("Content-Length", str(len(chunk)))
        self.end_headers()
        self.wfile.write(chunk)

srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
t = threading.Thread(target=srv.serve_forever, daemon=True)
t.start()
url = f"http://127.0.0.1:{{srv.server_address[1]}}/blob"
print(json.dumps({{"event": "ready", "url": url, "peer_rx_bytes": 0, "storage": storage}}), flush=True)
for line in sys.stdin:
    if line.strip() == "stats":
        print(json.dumps({{"event": "stats", "peer_rx_bytes": len(payload), "active_streams": 0}}), flush=True)
srv.shutdown()
srv.server_close()
if {emit_final!r}:
    print(json.dumps({{"event": "final", "peer_rx_bytes": len(payload), "active_streams": 0}}), flush=True)
if not {leak_storage!r}:
    shutil.rmtree(storage, ignore_errors=True)
sys.exit({exit_code})
"""
        script_path.write_text(script, encoding="utf-8")
        script_path.chmod(0o755)

    def _quiet_host_state(self) -> dict[str, Any]:
        return {
            "epoch": 1700000000.0,
            "cores": 4,
            "busy": 0.01,
            "busy_window_s": 0.05,
            "load1": 0.1,
            "load5": 0.1,
            "load15": 0.1,
            "max_busy": 0.15,
            "max_load_per_core": 0.5,
            "max_start_temp_c": 75.0,
            "max_pair_temp_delta_c": 3.0,
            "governor": {"supported": False, "governors": [], "per_cpu_count": 0, "governor_match": True},
            "thermal": {"supported": False, "temp_c": None, "sensor": None, "all_sensors": []},
            "throttles": {"supported": False, "package": None, "core": None},
            "pair_temp_delta_c": None,
            "gate_failures": [],
            "quiet": True,
        }

    def test_run_trial_fails_closed_on_nonzero_exit_missing_fd_and_teardown_leaks(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fx_path = tmp_path / "fx.bin"
            fixture = p2p_range_16m.generate_deterministic_fixture(fx_path, size_bytes=64 * 1024, seed=7)
            seed_info = {"peer": {"publicKey": "0" * 64, "host": "127.0.0.1", "port": 1}, "entry": {}}
            neg = {
                "positive_control_ok": True,
                "wrong_hash_rejected": True,
                "seeder_offline_rejected": True,
            }

            good_bin = tmp_path / "recv_ok"
            bad_rc_bin = tmp_path / "recv_rc7"
            no_final_bin = tmp_path / "recv_nofinal"
            leak_storage_bin = tmp_path / "recv_leak"
            self._write_fake_receiver_script(good_bin, fx_path, exit_code=0)
            self._write_fake_receiver_script(bad_rc_bin, fx_path, exit_code=7)
            self._write_fake_receiver_script(no_final_bin, fx_path, exit_code=0, emit_final=False)
            self._write_fake_receiver_script(leak_storage_bin, fx_path, exit_code=0, leak_storage=True)

            quiet = self._quiet_host_state()
            with (
                mock.patch.object(hostguard, "require_quiet", return_value=quiet),
                mock.patch.object(hostguard, "state", return_value=quiet),
            ):
                # 1. Positive control: clean exit 0 + real FD telemetry passes.
                ok_trial = p2p_range_16m.run_trial(
                    trial_id="t-ok",
                    pair_index=0,
                    order_in_pair=0,
                    arm="rust",
                    warmup=False,
                    fixture=fixture,
                    seed_info=seed_info,
                    negative_controls=neg,
                    rust_serve_bin=good_bin,
                    timeout_s=15.0,
                )
                self.assertTrue(ok_trial["ok"], ok_trial["errors"])
                self.assertTrue(ok_trial["parity"]["fd_leak_ok"])
                self.assertIsNotNone(ok_trial["metrics"]["fd_delta"])

                # 2. Nonzero receiver exit code MUST fail closed even after valid HTTP 206.
                rc7_trial = p2p_range_16m.run_trial(
                    trial_id="t-rc7",
                    pair_index=0,
                    order_in_pair=0,
                    arm="rust",
                    warmup=False,
                    fixture=fixture,
                    seed_info=seed_info,
                    negative_controls=neg,
                    rust_serve_bin=bad_rc_bin,
                    timeout_s=15.0,
                )
                self.assertFalse(rc7_trial["ok"])
                self.assertTrue(
                    any("receiver_nonzero_exit: rc=7" in e for e in rc7_trial["errors"]),
                    rc7_trial["errors"],
                )

                # 3. Missing `final` teardown event MUST fail closed.
                nf_trial = p2p_range_16m.run_trial(
                    trial_id="t-nofinal",
                    pair_index=0,
                    order_in_pair=0,
                    arm="rust",
                    warmup=False,
                    fixture=fixture,
                    seed_info=seed_info,
                    negative_controls=neg,
                    rust_serve_bin=no_final_bin,
                    timeout_s=15.0,
                )
                self.assertFalse(nf_trial["ok"])
                self.assertTrue(
                    any("receiver_final_event_error" in e for e in nf_trial["errors"]),
                    nf_trial["errors"],
                )

                # 4. Uncleaned temp storage directory MUST fail closed and be removed by harness.
                leak_trial = p2p_range_16m.run_trial(
                    trial_id="t-leak",
                    pair_index=0,
                    order_in_pair=0,
                    arm="rust",
                    warmup=False,
                    fixture=fixture,
                    seed_info=seed_info,
                    negative_controls=neg,
                    rust_serve_bin=leak_storage_bin,
                    timeout_s=15.0,
                )
                self.assertFalse(leak_trial["ok"])
                leak_errs = [e for e in leak_trial["errors"] if "receiver_storage_not_cleaned:" in e]
                self.assertTrue(leak_errs, leak_trial["errors"])
                leaked_path = Path(leak_errs[0].split("receiver_storage_not_cleaned:", 1)[1].strip())
                self.assertFalse(leaked_path.exists())

                # 5. Missing FD counts MUST NOT pass as fd_leak_ok=True.
                fake_tele = {
                    "sample_count": 2,
                    "cpu_s_delta": 0.05,
                    "rss_peak_bytes": 1024,
                    "pss_peak_bytes": 1024,
                    "private_dirty_peak_bytes": 1024,
                    "threads_peak": 2,
                    "fd_start": None,
                    "fd_end": None,
                    "fd_delta": None,
                    "samples": [],
                }
                with mock.patch.object(telemetry.ProcessTreeSampler, "stop", return_value=fake_tele):
                    nofd_trial = p2p_range_16m.run_trial(
                        trial_id="t-nofd",
                        pair_index=0,
                        order_in_pair=0,
                        arm="rust",
                        warmup=False,
                        fixture=fixture,
                        seed_info=seed_info,
                        negative_controls=neg,
                        rust_serve_bin=good_bin,
                        timeout_s=15.0,
                    )
                self.assertFalse(nofd_trial["ok"])
                self.assertFalse(nofd_trial["parity"]["fd_leak_ok"])
                self.assertTrue(
                    any("fd_telemetry_missing" in e for e in nofd_trial["errors"]),
                    nofd_trial["errors"],
                )

    def test_cmd_run_preserves_prior_completed_pairs_on_busy_host_abort(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fake_bare = tmp_path / "bare"
            fake_bare.write_text("#!/bin/sh\necho 'v1.38.0'\n", encoding="utf-8")
            fake_bare.chmod(0o755)
            out_dir = tmp_path / "abort-run"

            with contextlib.redirect_stdout(io.StringIO()):
                rc_prep = bench_run.main([
                    "prepare",
                    "--out",
                    str(out_dir),
                    "--profile",
                    "nuc-smoke",
                    "--arms",
                    "js",
                    "--pairs",
                    "2",
                    "--warmups",
                    "0",
                    "--fixture-bytes",
                    str(64 * 1024),
                    "--bare-bin",
                    str(fake_bare),
                    "--preflight-window",
                    "0.01",
                ])
            self.assertEqual(rc_prep, 0)
            prepared = json.loads((out_dir / "plan.json").read_text(encoding="utf-8"))
            fixture = prepared["fixtures"][0]

            completed_trial = {
                "trial_id": "p00-0-js",
                "pair_index": 0,
                "order_in_pair": 0,
                "arm": "js",
                "case": p2p_range_16m.CASE_ID,
                "warmup": False,
                "started_utc": "2026-12-11T16:00:00+00:00",
                "ok": True,
                "excluded": False,
                "exclusion_reason": None,
                "host_pre": {"busy": 0.02, "load1": 0.2, "cores": 4, "quiet": True},
                "host_post": {"busy": 0.03, "load1": 0.2, "cores": 4, "quiet": True},
                "thermal_c_start": 50.0,
                "thermal_c_end": 51.0,
                "throttle_delta": {"supported": False, "package": None, "core": None},
                "metrics": {
                    "ttfb_ms": 5.0,
                    "elapsed_s": 0.05,
                    "goodput_mbps": 1.31,
                    "mid80_goodput_mbps": 1.35,
                    "bytes": fixture["bytes"],
                    "cpu_s": 0.01,
                    "cpu_s_per_gib": 163.84,
                    "pss_bytes": 10_000_000,
                    "private_dirty_bytes": 8_000_000,
                    "rss_bytes": 12_000_000,
                    "fd_start": 10,
                    "fd_end": 10,
                    "fd_delta": 0,
                    "threads_peak": 4,
                    "chunk_latency_ms": {"p50": 1.0, "p95": 2.0, "p99": 2.5, "p99_9": 2.6},
                },
                "proof": {
                    "verifier_sha256": verifier.verifier_source_sha256(),
                    "http_status": 206,
                    "content_range": f"bytes 0-{fixture['bytes'] - 1}/{fixture['bytes']}",
                    "expected_content_range": f"bytes 0-{fixture['bytes'] - 1}/{fixture['bytes']}",
                    "expected_bytes": fixture["bytes"],
                    "actual_bytes": fixture["bytes"],
                    "expected_sha256": fixture["sha256"],
                    "actual_sha256": fixture["sha256"],
                    "peer_rx_delta_bytes": fixture["bytes"],
                    "positive_control_ok": True,
                    "negative_controls": {
                        "seeder_offline_rejected": True,
                        "wrong_hash_rejected": True,
                    },
                },
                "parity": {
                    "canonical_status": 206,
                    "canonical_range": f"bytes 0-{fixture['bytes'] - 1}/{fixture['bytes']}",
                    "canonical_headers": {"accept-ranges": "bytes"},
                    "fd_leak_ok": True,
                    "silent_drop_ok": True,
                },
                "errors": [],
                "artifacts": [],
            }

            call_count = 0

            def fake_run_trial(**kwargs: Any) -> dict[str, Any]:
                nonlocal call_count
                call_count += 1
                if call_count == 1:
                    return completed_trial
                raise hostguard.BusyHost({"quiet": False, "gate_failures": ["busy 0.91 > 0.15"]})

            run_stdout = io.StringIO()
            with (
                contextlib.redirect_stdout(run_stdout),
                mock.patch.object(
                    p2p_range_16m,
                    "run_negative_controls",
                    return_value={
                        "positive_control_ok": True,
                        "wrong_hash_rejected": True,
                        "seeder_offline_rejected": True,
                    },
                ),
                mock.patch.object(
                    p2p_range_16m,
                    "start_seeder",
                    return_value=(None, {"peer": {}, "entry": {}}),
                ),
                mock.patch.object(
                    p2p_range_16m,
                    "stop_process",
                    return_value={
                        "returncode": 0,
                        "killed": False,
                        "stray_processes_killed": False,
                        "stderr": "",
                    },
                ),
                mock.patch.object(p2p_range_16m, "run_trial", side_effect=fake_run_trial),
            ):
                rc_run = bench_run.main(["run", "--out", str(out_dir), "--resamples", "200"])

            self.assertEqual(rc_run, hostguard.EXIT_BUSY)
            run_evt = json.loads(run_stdout.getvalue().strip().splitlines()[-1])
            self.assertEqual(run_evt["outcome"], "aborted")
            self.assertTrue(run_evt["aborted"])
            self.assertEqual(run_evt["completed_trials"], 1)
            bench_path = out_dir / "BENCH.v1.json"
            runs_path = out_dir / "runs.jsonl"
            self.assertTrue(bench_path.is_file())
            self.assertTrue(runs_path.is_file())

            record = json.loads(bench_path.read_text(encoding="utf-8"))
            self.assertEqual(record["outcome"], "aborted")
            self.assertEqual(len(record["trials"]), 1)
            self.assertEqual(record["trials"][0]["trial_id"], "p00-0-js")

            otava_lines = [ln for ln in runs_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
            self.assertEqual(len(otava_lines), 1)
            self.assertEqual(json.loads(otava_lines[0])["attributes"]["trial_id"], "p00-0-js")

    def test_failed_control_exit_and_failed_seeder_outcome_propagate_to_verify(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            fx_path = tmp_path / "fx.bin"
            fixture = p2p_range_16m.generate_deterministic_fixture(fx_path, size_bytes=64 * 1024, seed=11)
            fake_bare = tmp_path / "bare"
            fake_bare.write_text("#!/bin/sh\necho 'v1.38.0'\n", encoding="utf-8")
            fake_bare.chmod(0o755)

            # 1. Nonzero exit code from a control process MUST fail run_negative_controls.
            fake_proc = mock.MagicMock()
            with (
                mock.patch.object(
                    p2p_range_16m,
                    "start_seeder",
                    return_value=(fake_proc, {"peer": {}, "entry": {}}),
                ),
                mock.patch.object(subprocess, "Popen", return_value=fake_proc),
                mock.patch.object(
                    p2p_range_16m,
                    "_read_json_line",
                    side_effect=[
                        {"event": "ready", "url": "http://127.0.0.1:1/live"},
                        {"event": "ready", "url": "http://127.0.0.1:1/offline"},
                    ],
                ),
                mock.patch.object(
                    p2p_range_16m,
                    "_run_verifier_subprocess",
                    side_effect=[
                        {"ok": True},
                        {"rejected": True, "failure_code": "sha256_mismatch"},
                        {"rejected": True, "failure_code": "network_error"},
                    ],
                ),
                mock.patch.object(
                    p2p_range_16m,
                    "stop_process",
                    side_effect=[
                        {"returncode": 5, "killed": False, "stray_processes_killed": False, "stderr": "boom"},
                        {"returncode": 0, "killed": False, "stray_processes_killed": False, "stderr": ""},
                        {"returncode": 0, "killed": False, "stray_processes_killed": False, "stderr": ""},
                        {"returncode": None, "killed": False, "stray_processes_killed": False, "stderr": ""},
                        {"returncode": None, "killed": False, "stray_processes_killed": False, "stderr": ""},
                    ],
                ),
            ):
                neg_res = p2p_range_16m.run_negative_controls(
                    fixture=fixture,
                    bare_bin=fake_bare,
                    timeout_s=10.0,
                )
            self.assertFalse(neg_res["controls_teardown_ok"])
            self.assertFalse(neg_res["positive_control_ok"])
            self.assertFalse(neg_res["wrong_hash_rejected"])
            self.assertFalse(neg_res["seeder_offline_rejected"])
            self.assertTrue(
                any("control_live_receiver_nonzero_exit: rc=5" in e for e in neg_res["control_errors"]),
                neg_res["control_errors"],
            )

            # 2. Failed seeder teardown in cmd_run writes outcome='failed' AND verify rejects it.
            out_dir = tmp_path / "seeder-fail-run"
            with contextlib.redirect_stdout(io.StringIO()):
                rc_prep = bench_run.main([
                    "prepare",
                    "--out",
                    str(out_dir),
                    "--profile",
                    "nuc-smoke",
                    "--arms",
                    "js",
                    "--pairs",
                    "1",
                    "--warmups",
                    "0",
                    "--fixture-bytes",
                    str(64 * 1024),
                    "--bare-bin",
                    str(fake_bare),
                    "--preflight-window",
                    "0.01",
                ])
            self.assertEqual(rc_prep, 0)
            prepared = json.loads((out_dir / "plan.json").read_text(encoding="utf-8"))
            prep_fx = prepared["fixtures"][0]
            ok_trial = {
                "trial_id": "p00-0-js",
                "pair_index": 0,
                "order_in_pair": 0,
                "arm": "js",
                "case": p2p_range_16m.CASE_ID,
                "warmup": False,
                "started_utc": "2026-12-11T16:00:00+00:00",
                "ok": True,
                "excluded": False,
                "exclusion_reason": None,
                "host_pre": {"busy": 0.02, "load1": 0.2, "cores": 4, "quiet": True},
                "host_post": {"busy": 0.03, "load1": 0.2, "cores": 4, "quiet": True},
                "thermal_c_start": 50.0,
                "thermal_c_end": 51.0,
                "throttle_delta": {"supported": False, "package": None, "core": None},
                "metrics": {
                    "ttfb_ms": 5.0,
                    "elapsed_s": 0.05,
                    "goodput_mbps": 1.31,
                    "mid80_goodput_mbps": 1.35,
                    "bytes": prep_fx["bytes"],
                    "cpu_s": 0.01,
                    "cpu_s_per_gib": 163.84,
                    "pss_bytes": 10_000_000,
                    "private_dirty_bytes": 8_000_000,
                    "rss_bytes": 12_000_000,
                    "fd_start": 10,
                    "fd_end": 10,
                    "fd_delta": 0,
                    "threads_peak": 4,
                    "chunk_latency_ms": {"p50": 1.0, "p95": 2.0, "p99": 2.5, "p99_9": 2.6},
                },
                "proof": {
                    "verifier_sha256": verifier.verifier_source_sha256(),
                    "http_status": 206,
                    "content_range": f"bytes 0-{prep_fx['bytes'] - 1}/{prep_fx['bytes']}",
                    "expected_content_range": f"bytes 0-{prep_fx['bytes'] - 1}/{prep_fx['bytes']}",
                    "expected_bytes": prep_fx["bytes"],
                    "actual_bytes": prep_fx["bytes"],
                    "expected_sha256": prep_fx["sha256"],
                    "actual_sha256": prep_fx["sha256"],
                    "peer_rx_delta_bytes": prep_fx["bytes"],
                    "positive_control_ok": True,
                    "negative_controls": {
                        "seeder_offline_rejected": True,
                        "wrong_hash_rejected": True,
                    },
                },
                "parity": {
                    "canonical_status": 206,
                    "canonical_range": f"bytes 0-{prep_fx['bytes'] - 1}/{prep_fx['bytes']}",
                    "canonical_headers": {"accept-ranges": "bytes"},
                    "fd_leak_ok": True,
                    "silent_drop_ok": True,
                },
                "errors": [],
                "artifacts": [],
            }
            with (
                contextlib.redirect_stdout(io.StringIO()),
                mock.patch.object(
                    p2p_range_16m,
                    "run_negative_controls",
                    return_value={
                        "positive_control_ok": True,
                        "wrong_hash_rejected": True,
                        "seeder_offline_rejected": True,
                        "controls_teardown_ok": True,
                        "control_errors": [],
                    },
                ),
                mock.patch.object(
                    p2p_range_16m,
                    "start_seeder",
                    return_value=(None, {"peer": {}, "entry": {}}),
                ),
                mock.patch.object(
                    p2p_range_16m,
                    "stop_process",
                    return_value={
                        "returncode": 9,
                        "killed": False,
                        "stray_processes_killed": False,
                        "stderr": "seeder close failed",
                    },
                ),
                mock.patch.object(p2p_range_16m, "run_trial", return_value=ok_trial),
            ):
                rc_run = bench_run.main(["run", "--out", str(out_dir), "--resamples", "200"])

            self.assertEqual(rc_run, 1)
            persisted = json.loads((out_dir / "BENCH.v1.json").read_text(encoding="utf-8"))
            self.assertEqual(persisted["outcome"], "failed")
            audit = schema_check.verify_bench_record(
                persisted, allow_smoke=True, bootstrap_resamples=200
            )
            self.assertFalse(audit["ok"])
            self.assertFalse(audit["gates"]["zero_silent_errors"])
            self.assertTrue(
                any("record outcome is 'failed'" in e for e in audit["errors"]),
                audit["errors"],
            )

    def test_verifier_subprocess_nonzero_exit_never_accepts_control_or_positive_json(self) -> None:
        # Even if stdout printed ok=True or rejected=True, a nonzero verifier exit code MUST fail closed.
        pos_completed = subprocess.CompletedProcess(
            args=["verifier"],
            returncode=2,
            stdout=json.dumps({"ok": True, "errors": [], "proof": {}, "metrics": {}, "parity": {}}) + "\n",
            stderr="fatal verifier teardown error",
        )
        with mock.patch.object(subprocess, "run", return_value=pos_completed):
            pos_res = p2p_range_16m._run_verifier_subprocess(
                url="http://127.0.0.1:1/blob",
                start=0,
                expected_bytes=1024,
                total_size=1024,
                expected_sha256="a" * 64,
                mode="positive",
            )
        self.assertFalse(pos_res["ok"])
        self.assertEqual(pos_res["returncode"], 2)
        self.assertTrue(
            any("verifier_subprocess_nonzero_exit (positive): rc=2" in e for e in pos_res["errors"]),
            pos_res["errors"],
        )

        ctrl_completed = subprocess.CompletedProcess(
            args=["verifier"],
            returncode=3,
            stdout=json.dumps({"control": "wrong_hash", "rejected": True, "errors": []}) + "\n",
            stderr="crash after stdout",
        )
        with mock.patch.object(subprocess, "run", return_value=ctrl_completed):
            ctrl_res = p2p_range_16m._run_verifier_subprocess(
                url="http://127.0.0.1:1/blob",
                start=0,
                expected_bytes=1024,
                total_size=1024,
                expected_sha256="a" * 64,
                mode="wrong-hash",
            )
        self.assertFalse(ctrl_res["rejected"])
        self.assertEqual(ctrl_res["returncode"], 3)
        self.assertTrue(
            any("verifier_subprocess_nonzero_exit (wrong-hash): rc=3" in e for e in ctrl_res["errors"]),
            ctrl_res["errors"],
        )


if __name__ == "__main__":
    unittest.main()
