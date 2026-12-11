"""Unit tests for the Phase-1 PearTube Rust vs Bare/JS benchmark harness."""

from __future__ import annotations

import copy
import hashlib
import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from bench.cases import p2p_range_16m
from bench.lib import hostguard, schema_check, stats, telemetry, verifier
from bench.netlab import netlab


class _RangeFixtureHandler(http.server.BaseHTTPRequestHandler):
    payload: bytes = b""
    force_status: int | None = None
    truncate_bytes: int | None = None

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
        if self.truncate_bytes is not None:
            self.wfile.write(chunk[: self.truncate_bytes])
        else:
            self.wfile.write(chunk)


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

        # Negative control 1: wrong expected hash MUST be rejected
        neg_hash = verifier.run_wrong_hash_negative_control(
            self.url,
            start=0,
            expected_bytes=len(self.payload),
            total_size=len(self.payload),
            true_sha256=self.sha256,
        )
        self.assertTrue(neg_hash["rejected"])

        # Negative control 2: unreachable / offline endpoint MUST be rejected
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
        base = self._make_valid_record(pairs=6)

        # 1. Tampered plan.sha256
        r = copy.deepcopy(base)
        r["plan"]["sha256"] = "0" * 64
        self.assertFalse(schema_check.verify_bench_record(r, bootstrap_resamples=500)["ok"])

        # 2. Tampered summary median
        r = copy.deepcopy(base)
        r["summary"][0]["rust_stats"]["median"] = 9999.0
        self.assertFalse(schema_check.verify_bench_record(r, bootstrap_resamples=500)["ok"])

        # 3. Node-as-Bare cheating
        r = copy.deepcopy(base)
        r["builds"]["js"]["runtime"] = "node v22.11.0"
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["fair_parity"])

        # 4. Thermal throttle delta > 0
        r = copy.deepcopy(base)
        r["trials"][0]["throttle_delta"]["package"] = 1
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["caps_and_throttling"])

        # 5. Pair start temp delta > 3C
        r = copy.deepcopy(base)
        r["trials"][1]["thermal_c_start"] = 58.0
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["caps_and_throttling"])

        # 6. Dropped trial (silent drop)
        r = copy.deepcopy(base)
        r["trials"].pop()
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["zero_silent_errors"])

        # 7. Missing negative control
        r = copy.deepcopy(base)
        r["trials"][0]["proof"]["negative_controls"]["seeder_offline_rejected"] = False
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["work_executed_proof"])

        # 8. Zero peer_rx_delta_bytes (cached / no P2P work)
        r = copy.deepcopy(base)
        r["trials"][0]["proof"]["peer_rx_delta_bytes"] = 0
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["end_to_end_relevance"])

        # 9. Differential parity mismatch
        r = copy.deepcopy(base)
        r["trials"][0]["parity"]["canonical_headers"]["content-type"] = "text/plain"
        audit = schema_check.verify_bench_record(r, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])

        # 10. Fewer than 6 pairs rejected in strict nuc-full
        small = self._make_valid_record(pairs=4)
        audit = schema_check.verify_bench_record(small, bootstrap_resamples=500)
        self.assertFalse(audit["ok"])
        self.assertFalse(audit["gates"]["statistical_rigor"])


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
        proc = subprocess.run(
            [node_bin, str(p2p_range_16m.BARE_ADAPTER), "serve"],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=10,
        )
        self.assertNotEqual(proc.returncode, 0)
        # Either exits 2 from explicit Bare guard or fails resolving bare-process/global under Node.
        self.assertTrue(
            proc.returncode == 2 or "bare" in proc.stderr.lower(),
            f"unexpected stderr: {proc.stderr}",
        )

    def test_deterministic_fixture_generator(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            p1 = Path(tmp) / "a.bin"
            p2 = Path(tmp) / "b.bin"
            f1 = p2p_range_16m.generate_deterministic_fixture(p1, size_bytes=128 * 1024, seed=99)
            f2 = p2p_range_16m.generate_deterministic_fixture(p2, size_bytes=128 * 1024, seed=99)
            self.assertEqual(f1["sha256"], f2["sha256"])
            self.assertEqual(p1.read_bytes(), p2.read_bytes())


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


if __name__ == "__main__":
    unittest.main()
