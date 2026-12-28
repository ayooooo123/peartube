"""Unit tests for the deterministic offline playback & chaos benchmark harness."""
from __future__ import annotations

import copy
import hashlib
import json
import unittest
from pathlib import Path

from bench.cases.playback_cases import (
    CONTROL_DEFS,
    PLAYBACK_CASES,
    SOURCE_CASE_DEFS,
    default_sla,
    default_tolerances,
    profile_config,
)
from bench.lib.playback_eval import (
    build_baseline,
    build_summary_rows,
    compact_telemetry,
    compare_to_baseline,
    error_has_code,
    evaluate_trial,
    judge_control,
    metric_spec,
    verify_playback_record,
)
from bench.lib.schema_check import verify_bench_record
from bench.lib.stats import plan_sha256

REPO_ROOT = Path(__file__).resolve().parents[1]
ENGINE_SHA = hashlib.sha256(b"wasm-engine-test").hexdigest()
VIDEO_SHA = hashlib.sha256(b"video-fixture-test").hexdigest()
AUDIO_SHA = hashlib.sha256(b"audio-fixture-test").hexdigest()


def good_telemetry(*, fd_delta: int = 0, rss_growth: int = 8 * 1024 * 1024) -> dict:
    start = 100 * 1024 * 1024
    return {
        "available": True,
        "sample_count": 5,
        "endpoints_complete": True,
        "rss_start_bytes": start,
        "rss_end_bytes": start + rss_growth,
        "rss_peak_bytes": start + rss_growth,
        "rss_growth_bytes": rss_growth,
        "rss_peak_growth_bytes": rss_growth,
        "pss_start_bytes": start,
        "pss_end_bytes": start + rss_growth,
        "pss_peak_bytes": start + rss_growth,
        "pss_growth_bytes": rss_growth,
        "pss_peak_growth_bytes": rss_growth,
        "fd_start": 20,
        "fd_end": 20 + fd_delta,
        "fd_delta": fd_delta,
        "threads_peak": 7,
        "cpu_s_delta": 0.3,
    }


def proof_block() -> dict:
    return {
        "engine_sha256": ENGINE_SHA,
        "video_fixture_sha256": VIDEO_SHA,
        "audio_fixture_sha256": AUDIO_SHA,
    }


def make_seek_result() -> dict:
    base = {
        "direction": "forward",
        "first_video_pts": 5.0,
        "first_audio_pts": 5.02,
        "landing_within_gop": True,
        "frame_hash_ok": True,
        "stale_frame_bleed": False,
        "av_drift_ms": 20.0,
        "seek_ttff_ms": 400.0,
        "seek_ttff_sim_ms": 300.0,
        "seek_ttff_real_ms": 100.0,
        "fetch_count": 1,
    }
    samples = []
    for target, direction, cached in (
        (5.5, "forward", False),
        (5.75, "forward", True),
        (10.5, "backward", False),
        (10.75, "backward", True),
    ):
        s = dict(base)
        s["target_secs"] = target
        s["direction"] = direction
        s["fetch_count"] = 0 if cached else 2
        s["cached"] = cached
        s["first_video_pts"] = 5.0 if target < 10 else 10.0
        s["first_audio_pts"] = s["first_video_pts"] + 0.02
        s["seek_ttff_ms"] = 150.0 if cached else 400.0
        s["seek_ttff_sim_ms"] = 0.0 if cached else 300.0
        samples.append(s)
    return {
        "ok": True,
        "errors": [],
        "metrics": {
            "seek_samples": samples,
            "frame_hash_mismatches": 0,
            "frame_hash_checks": 4,
            "decoded_video_frames": 4,
            "decoded_audio_chunks": 12,
        },
        "proof": proof_block(),
    }


def make_storm_result() -> dict:
    return {
        "ok": True,
        "errors": [],
        "metrics": {
            "target_count": 8,
            "seek_targets": [5.0, 11.4, 0.0, 2.0, 8.0, 0.0, 11.0, 3.2],
            "deadlocks": 0,
            "step_budget_exceeded": False,
            "hang_detected": False,
            "stale_frame_bleed_count": 0,
            "content_hash_mismatch_count": 0,
            "mid_open_preempted": True,
            "near_eof_seeked": True,
            "zero_target_issued": True,
            "returned_to_zero": True,
            "seek_samples": [
                {
                    "target_secs": 5.0,
                    "first_video_pts": 5.0,
                    "first_audio_pts": 5.03,
                    "landing_within_gop": True,
                    "frame_hash_ok": True,
                    "stale_frame_bleed": False,
                    "seek_ttff_ms": 350.0,
                    "seek_ttff_sim_ms": 250.0,
                    "seek_ttff_real_ms": 100.0,
                }
            ],
            "final_target_secs": 3.2,
            "final_first_video_pts": 3.0,
            "final_first_audio_pts": 3.03,
            "final_frame_hash_ok": True,
            "final_landing_within_gop": True,
            "final_latency_ms": 240.0,
            "final_av_drift_ms": 20.0,
            "final_stale_frame_bleed": False,
            "max_seek_latency_ms": 400.0,
            "decoded_video_frames": 3,
            "decoded_audio_chunks": 10,
            "frame_hash_checks": 3,
            "frame_hash_mismatches": 0,
        },
        "proof": proof_block(),
    }


def make_open_close_result() -> dict:
    return {
        "ok": True,
        "errors": [],
        "metrics": {
            "cycle_count": 8,
            "cancel_counts": {
                "mid_resolve": 2,
                "mid_headers": 2,
                "mid_first_frame": 3,
                "mid_seek": 1,
            },
            "sources_cycled": ["youtube", "rumble", "soundcloud", "p2p"],
            "zombie_audio_chunks": 0,
            "zombie_video_frames": 0,
            "active_sockets_end": 0,
            "in_flight_requests_end": 0,
            "decoder_sessions_end": 0,
            "open_fds_internal_end": 0,
            "leaked_sessions": 0,
            "final_playback_ok": True,
            "final_frames_decoded": 3,
            "final_audio_chunks": 4,
            "final_frame_hash_ok": True,
            "final_frame_hash_mismatches": 0,
            "final_first_video_pts": 0.0,
            "final_first_audio_pts": 0.0,
            "final_open_ms": 300.0,
            "final_ttff_ms": 300.0,
            "final_ttfa_ms": 300.0,
            "final_open_sim_ms": 100.0,
            "final_open_real_ms": 200.0,
            "frame_hash_checks": 2,
            "frame_hash_mismatches": 0,
        },
        "proof": proof_block(),
    }


def make_stall_result() -> dict:
    return {
        "ok": True,
        "errors": [],
        "metrics": {
            "stall_events": 1,
            "stall_recovered": True,
            "stall_recovery_ms": 700.0,
            "stall_recovery_sim_ms": 600.0,
            "stall_recovery_real_ms": 100.0,
            "stall_dropped_frames": 5,
            "throttle_events": 1,
            "refresh_events": 1,
            "refresh_http_403_count": 1,
            "refresh_recovered": True,
            "refresh_recovery_ms": 500.0,
            "refresh_recovery_sim_ms": 400.0,
            "refresh_recovery_real_ms": 100.0,
            "refresh_dropped_frames": 2,
            "total_dropped_frames": 7,
            "frames_after_recovery": 10,
            "final_frames_decoded": 40,
            "final_audio_chunks": 20,
            "frame_hash_checks": 5,
            "frame_hash_mismatches": 0,
            "range_requests": 4,
            "http_403_count": 1,
            "refresh_events_total": 1,
            "stall_events_total": 1,
        },
        "proof": proof_block(),
    }


def eval_case(case_id: str, result: dict, telemetry: dict | None = None, *, compact: bool = True) -> dict:
    cfg = dict(profile_config("playback-control"))
    cfg["compact"] = compact
    return evaluate_trial(
        case_id,
        result,
        telemetry if telemetry is not None else good_telemetry(),
        config=cfg,
        sla=default_sla(),
        engine_sha256=ENGINE_SHA,
        fixture_shas={"video": VIDEO_SHA, "audio": AUDIO_SHA},
    )


def make_trial(case_id: str, pair_index: int, evaluation: dict, raw_result: dict) -> dict:
    return {
        "kind": "playback",
        "trial_id": case_id,
        "pair_index": pair_index,
        "order_in_pair": 0,
        "arm": "wasm",
        "case": case_id,
        "warmup": False,
        "started_utc": "2026-12-22T00:00:00+00:00",
        "ok": bool(evaluation["ok"]),
        "excluded": False,
        "errors": list(evaluation["errors"]),
        "metrics": evaluation["metrics"],
        "samples": evaluation["samples"],
        "proof": {
            "engine_sha256": ENGINE_SHA,
            "video_fixture_sha256": VIDEO_SHA,
            "audio_fixture_sha256": AUDIO_SHA,
            "reference_engine_sha256": ENGINE_SHA,
            "telemetry": good_telemetry(),
            "raw_result": raw_result,
            "driver_ok": True,
            "timeout": False,
            "timeout_ms": None,
            "wall_ms": 123.0,
            "stderr_tail": "",
            "raw_result_artifact": f"cases/{case_id}.result.json",
            "raw_telemetry_artifact": f"cases/{case_id}.telemetry.json",
        },
    }


def make_record() -> dict:
    storm = make_storm_result()
    close = make_open_close_result()
    trials = [
        make_trial("chaos_seek_storm", 0, eval_case("chaos_seek_storm", storm), storm),
        make_trial("chaos_open_close", 1, eval_case("chaos_open_close", close), close),
    ]
    plan_wo = {
        "seed": 20261222,
        "pairs": 2,
        "order": [{"pair_index": 0, "arms": ["wasm"]}, {"pair_index": 1, "arms": ["wasm"]}],
        "warmups": 0,
        "cases": ["chaos_seek_storm", "chaos_open_close"],
        "exclusion_rules": {
            "drop_silently": False,
            "max_busy": 0,
            "max_load_per_core": 0,
            "max_start_temp_c": 90,
            "max_pair_temp_delta_c": 5,
            "max_throttle_delta": 0,
            "max_fd_leak": 2,
        },
    }
    plan = dict(plan_wo)
    plan["sha256"] = plan_sha256(plan_wo)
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
        "schema_version": 1,
        "kind": "playback",
        "run_id": "playback-test",
        "created_utc": "2026-12-22T00:00:00+00:00",
        "profile": "playback-pr",
        "outcome": "passed",
        "plan": plan,
        "builds": {
            "js": dict(absent),
            "rust": dict(absent),
            "wasm": {
                "present": True,
                "shas": {"wasm_sha256": ENGINE_SHA},
                "dirty": False,
                "lock_sha256": None,
                "runtime": "wasm",
                "toolchain": "shipped-web-assets",
                "build_argv": [],
                "features": ["simd128"],
                "artifact_sha256": ENGINE_SHA,
            },
        },
        "target": {
            "host": "offline-runner",
            "kernel": "linux test",
            "cpu": {
                "model": "test-cpu",
                "logical_cores": 4,
                "physical_cores": 2,
                "governors": [],
                "governor_match": True,
            },
            "ram_bytes": 1024,
            "filesystem": "offline-local-replay",
            "affinity": {"enabled": False, "cpus": [], "command_prefix": []},
            "network": {"mode": "offline-local-replay", "profile": "clean_wan"},
            "thermal_policy": {
                "max_start_temp_c": 90.0,
                "max_pair_temp_delta_c": 5.0,
                "require_zero_throttle": False,
            },
            "telemetry_artifact": "compact-in-trials.proof.telemetry",
        },
        "fixtures": [
            {
                "id": "synthetic_av_v1",
                "bytes": 100,
                "sha256": VIDEO_SHA,
                "seed": 20261222,
                "generator": "test",
                "path": "bench/fixtures/synthetic_av.mp4",
            },
            {
                "id": "synthetic_audio_v1",
                "bytes": 100,
                "sha256": AUDIO_SHA,
                "seed": 20261222,
                "generator": "test",
                "path": "bench/fixtures/synthetic_audio.wav",
            },
        ],
        "trials": trials,
        "summary": build_summary_rows(trials),
        "playback": {
            "harness": "offline-multi-source-wasm-v1",
            "driver": "bench/adapters/playback_wasm_driver.mjs",
            "source_model": "bench/adapters/playback_source_sim.mjs",
            "profile_config": profile_config("playback-pr"),
            "config": dict(profile_config("playback-control"), compact=True),
            "network_profile": "clean_wan",
            "seed": 20261222,
            "slas": default_sla(),
            "tolerances": default_tolerances(),
            "gate_passed": True,
            "baseline_check": None,
        },
        "artifacts": [
            {
                "kind": "summary_markdown",
                "path": "summary.md",
                "sha256": hashlib.sha256(b"summary").hexdigest(),
                "bytes": 7,
            }
        ],
    }


class PlaybackProfileTests(unittest.TestCase):
    def test_profiles_meet_milestone_counts_and_netlab_profile(self):
        pr = profile_config("playback-pr")
        self.assertTrue(25 <= pr["chaos_seeks"] <= 50)
        self.assertGreaterEqual(pr["chaos_opens"], 25)
        nightly = profile_config("playback-nightly")
        self.assertTrue(25 <= nightly["chaos_seeks"] <= 50)
        self.assertGreaterEqual(nightly["chaos_opens"], 25)
        control = profile_config("playback-control")
        self.assertTrue(control["compact"])
        self.assertEqual(control["seek_targets"], [5.5, 5.75])
        families = {d["family"] for d in SOURCE_CASE_DEFS.values()}
        self.assertEqual(
            families,
            {"youtube-like", "rumble-like", "soundcloud-like", "p2p-hyperblob"},
        )
        profiles = json.loads((REPO_ROOT / "bench/netlab/profiles.json").read_text())["profiles"]
        self.assertIn("clean_wan", profiles)
        self.assertIn("bursty_wireless", profiles)

    def test_compact_telemetry_preserves_growth_and_fd(self):
        raw = {
            "sample_count": 2,
            "endpoints_complete": True,
            "rss_peak_bytes": 150,
            "pss_peak_bytes": 140,
            "fd_start": 10,
            "fd_end": 12,
            "fd_delta": 2,
            "threads_peak": 4,
            "cpu_s_delta": 0.5,
            "samples": [
                {"rss_bytes": 100, "pss_bytes": 90},
                {"rss_bytes": 110, "pss_bytes": 100},
            ],
        }
        compact = compact_telemetry(raw)
        self.assertTrue(compact["available"])
        self.assertEqual(compact["rss_peak_growth_bytes"], 50.0)
        self.assertEqual(compact["pss_peak_growth_bytes"], 50.0)
        self.assertEqual(compact["fd_delta"], 2)


class PlaybackControlMutationTests(unittest.TestCase):
    def test_positive_synthetic_cases_pass(self):
        cases = [
            ("seek_latency", make_seek_result()),
            ("chaos_seek_storm", make_storm_result()),
            ("chaos_open_close", make_open_close_result()),
            ("network_stall_refresh", make_stall_result()),
        ]
        for case_id, result in cases:
            with self.subTest(case=case_id):
                ev = eval_case(case_id, result)
                self.assertTrue(ev["ok"], ev["errors"])

    def test_stale_frame_bleed_fails(self):
        result = make_seek_result()
        result["metrics"]["seek_samples"][0]["stale_frame_bleed"] = True
        ev = eval_case("seek_latency", result)
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "stale_frame_bleed"))

    def test_deadlock_timeout_fails(self):
        ev = evaluate_trial(
            "chaos_seek_storm",
            None,
            {"available": False, "sample_count": 0, "endpoints_complete": False},
            config=profile_config("playback-control"),
            timed_out=True,
            timeout_ms=10000.0,
        )
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "driver_timeout"))

    def test_final_target_mismatch_fails(self):
        result = make_storm_result()
        result["metrics"]["final_landing_within_gop"] = False
        result["metrics"]["final_frame_hash_ok"] = False
        ev = eval_case("chaos_seek_storm", result)
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "final_target_outside_gop"))
        self.assertTrue(error_has_code(ev["errors"], "final_frame_hash_mismatch"))

    def test_zombie_audio_fails(self):
        result = make_open_close_result()
        result["metrics"]["zombie_audio_chunks"] = 4
        ev = eval_case("chaos_open_close", result)
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "zombie_audio"))

    def test_fd_leak_fails(self):
        result = make_open_close_result()
        ev = eval_case("chaos_open_close", result, good_telemetry(fd_delta=8))
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "telemetry_fd_leak"))

    def test_rss_leak_fails(self):
        result = make_open_close_result()
        ev = eval_case("chaos_open_close", result, good_telemetry(rss_growth=200 * 1024 * 1024))
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "telemetry_rss_growth"))

    def test_decoder_leak_fails(self):
        result = make_open_close_result()
        result["metrics"]["decoder_sessions_end"] = 2
        ev = eval_case("chaos_open_close", result)
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "decoder_leak"))

    def test_refresh_not_recovered_fails(self):
        result = make_stall_result()
        result["metrics"]["refresh_recovered"] = False
        ev = eval_case("network_stall_refresh", result)
        self.assertFalse(ev["ok"])
        self.assertTrue(error_has_code(ev["errors"], "refresh_not_recovered"))

    def test_control_defs_cover_required_fault_classes(self):
        faults = {f for c in CONTROL_DEFS for f in c.faults}
        self.assertTrue(
            {"stale-frame", "hang", "fd-leak", "rss-leak", "zombie-audio", "final-target"}
            <= faults
        )
        self.assertTrue(any(not c.expect_fail for c in CONTROL_DEFS))
        self.assertTrue(any(c.expect_fail for c in CONTROL_DEFS))


class PlaybackRecordAndBaselineTests(unittest.TestCase):
    def test_record_roundtrip_verify_and_tamper_detection(self):
        record = make_record()
        audit = verify_playback_record(record)
        self.assertTrue(audit["ok"], audit["errors"])
        self.assertTrue(verify_bench_record(record)["ok"])
        tampered = copy.deepcopy(record)
        tampered["summary"][0]["stats"]["p50"] = 1.0
        audit2 = verify_bench_record(tampered)
        self.assertFalse(audit2["ok"])
        self.assertTrue(any("summary" in e for e in audit2["errors"]))
        tampered_raw = copy.deepcopy(record)
        raw = tampered_raw["trials"][0]["proof"]["raw_result"]
        raw["metrics"]["final_landing_within_gop"] = False
        audit3 = verify_bench_record(tampered_raw)
        self.assertFalse(audit3["ok"])
        self.assertTrue(any("ok mismatch" in e or "errors mismatch" in e for e in audit3["errors"]))

    def test_baseline_build_and_regression_check(self):
        record = make_record()
        baseline = build_baseline(record)
        self.assertEqual(baseline["schema"], "PEARTUBE_PLAYBACK_BASELINE.v1")
        self.assertEqual(baseline["engine_sha256"], ENGINE_SHA)
        self.assertIn("chaos_open_close", baseline["cases"])
        self.assertIn("chaos_final_open_sim_ms", baseline["cases"]["chaos_open_close"])
        # Tight deterministic network metric is checked exactly within tolerance.
        rows = copy.deepcopy(record["summary"])
        ok = compare_to_baseline(rows, baseline)
        self.assertTrue(ok["ok"], ok["errors"])
        for row in rows:
            if row["case"] == "chaos_open_close" and row["metric"] == "chaos_final_open_sim_ms":
                row["stats"]["p50"] = 1000.0
        reg = compare_to_baseline(rows, baseline)
        self.assertFalse(reg["ok"])
        self.assertTrue(any("baseline_regression" in e for e in reg["errors"]))
        self.assertEqual(
            metric_spec("cold_sim_ms"),
            {"unit": "ms", "direction": "lower_is_better", "tolerance": "tight"},
        )
        self.assertEqual(metric_spec("cold_open_ms")["tolerance"], "loose")

    def test_control_judge_requires_expected_failure(self):
        ctrl = {
            "name": "neg",
            "case": "seek_latency",
            "faults": ["stale-frame"],
            "expect_fail": True,
            "expected_error": "stale_frame_bleed",
        }
        self.assertTrue(
            judge_control(ctrl, {"ok": False, "errors": ["stale_frame_bleed: idx=0"]})["passed"]
        )
        self.assertFalse(
            judge_control(ctrl, {"ok": False, "errors": ["other_error"]})["passed"]
        )
        self.assertFalse(judge_control(ctrl, {"ok": True, "errors": []})["passed"])
        pos = {"name": "pos", "case": "seek_latency", "faults": [], "expect_fail": False}
        self.assertTrue(judge_control(pos, {"ok": True, "errors": []})["passed"])
        self.assertFalse(judge_control(pos, {"ok": False, "errors": ["x"]})["passed"])

    def test_playback_cases_registry(self):
        self.assertEqual(len(PLAYBACK_CASES), 9)
        self.assertTrue(set(SOURCE_CASE_DEFS) <= set(PLAYBACK_CASES))


if __name__ == "__main__":
    unittest.main()
