"""Evaluation, BENCH.v1 playback record verification, controls, and baseline checks
for the deterministic offline multi-source playback & chaos benchmark.

This module is pure Python (stdlib only) and isolated from subprocess/Node
execution so every assertion, control, and schema check is unit-testable with
synthetic driver results.
"""
from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

from bench.cases.playback_cases import (
    CHAOS_CASES,
    DEFAULT_SLA,
    DEFAULT_TOLERANCES,
    PLAYBACK_CASES,
    PLAYBACK_PROFILES,
    SOURCE_CASES,
    SOURCE_CASE_DEFS,
)
from bench.lib.stats import percentile, plan_sha256, summarize_samples

HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
SOURCE_METRIC_SUFFIXES = (
    "resolve_ms",
    "headers_ms",
    "ttff_ms",
    "ttfa_ms",
    "open_ms",
    "sim_ms",
    "real_ms",
)


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and bool(HEX64_RE.match(value))


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_num(value: Any) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _round(value: float, digits: int = 3) -> float:
    return round(float(value), digits)


def error_has_code(errors: list[str], code: str) -> bool:
    return any(err == code or err.startswith(code + ":") or code in err for err in errors)


def metric_spec(metric: str) -> dict[str, str]:
    """Unit/direction/tolerance class for a playback summary metric."""
    if metric.endswith("_sim_ms"):
        return {"unit": "ms", "direction": "lower_is_better", "tolerance": "tight"}
    if metric.endswith("_ms"):
        return {"unit": "ms", "direction": "lower_is_better", "tolerance": "loose"}
    if metric in ("total_dropped_frames", "stall_dropped_frames", "refresh_dropped_frames"):
        return {"unit": "frames", "direction": "lower_is_better", "tolerance": "none"}
    return {"unit": "count", "direction": "lower_is_better", "tolerance": "none"}


def compact_telemetry(summary: dict[str, Any] | None) -> dict[str, Any]:
    """Extract the compact, portable part of ProcessTreeSampler.summarize()."""
    if not isinstance(summary, dict):
        return {
            "available": False,
            "sample_count": 0,
            "endpoints_complete": False,
        }
    samples = summary.get("samples") or []
    first = samples[0] if samples and isinstance(samples[0], dict) else {}
    last = samples[-1] if samples and isinstance(samples[-1], dict) else {}

    def pick(sample: dict[str, Any], key: str) -> float | int | None:
        val = sample.get(key)
        return val if _is_num(val) else None

    rss_start = pick(first, "rss_bytes")
    rss_end = pick(last, "rss_bytes")
    rss_peak = summary.get("rss_peak_bytes")
    rss_peak = rss_peak if _is_num(rss_peak) else None
    pss_start = pick(first, "pss_bytes")
    pss_end = pick(last, "pss_bytes")
    pss_peak = summary.get("pss_peak_bytes")
    pss_peak = pss_peak if _is_num(pss_peak) else None

    def growth(a: Any, b: Any) -> float | None:
        if _is_num(a) and _is_num(b):
            return _round(max(0.0, float(b) - float(a)), 3)
        return None

    return {
        "available": True,
        "sample_count": int(summary.get("sample_count") or 0),
        "endpoints_complete": bool(summary.get("endpoints_complete")),
        "rss_start_bytes": int(rss_start) if rss_start is not None else None,
        "rss_end_bytes": int(rss_end) if rss_end is not None else None,
        "rss_peak_bytes": int(rss_peak) if rss_peak is not None else None,
        "rss_growth_bytes": growth(rss_start, rss_end),
        "rss_peak_growth_bytes": growth(rss_start, rss_peak),
        "pss_start_bytes": int(pss_start) if pss_start is not None else None,
        "pss_end_bytes": int(pss_end) if pss_end is not None else None,
        "pss_peak_bytes": int(pss_peak) if pss_peak is not None else None,
        "pss_growth_bytes": growth(pss_start, pss_end),
        "pss_peak_growth_bytes": growth(pss_start, pss_peak),
        "fd_start": summary.get("fd_start"),
        "fd_end": summary.get("fd_end"),
        "fd_delta": summary.get("fd_delta"),
        "threads_peak": summary.get("threads_peak"),
        "cpu_s_delta": summary.get("cpu_s_delta"),
    }


def _check_telemetry(
    case_id: str,
    telemetry: dict[str, Any] | None,
    sla: dict[str, Any],
    errors: list[str],
) -> None:
    if not isinstance(telemetry, dict) or not telemetry.get("available"):
        errors.append("telemetry_missing: engine process-tree telemetry unavailable")
        return
    if int(telemetry.get("sample_count") or 0) < 1:
        errors.append("telemetry_missing: zero telemetry samples")
    if not telemetry.get("endpoints_complete"):
        errors.append("telemetry_endpoints_incomplete: start/end proc samples missing")
    if case_id not in CHAOS_CASES:
        return
    max_fd = int(sla.get("max_fd_delta", 2))
    fd_delta = telemetry.get("fd_delta")
    if not _is_int(fd_delta):
        errors.append("telemetry_fd_unavailable: /proc fd delta unavailable")
    elif fd_delta > max_fd:
        errors.append(f"telemetry_fd_leak: fd_delta={fd_delta} max={max_fd}")
    max_rss = int(sla.get("max_rss_growth_bytes", 96 * 1024 * 1024))
    rss_peak_growth = telemetry.get("rss_peak_growth_bytes")
    rss_growth = telemetry.get("rss_growth_bytes")
    if not _is_num(rss_peak_growth):
        errors.append("telemetry_rss_unavailable: RSS growth unavailable")
    else:
        growth = max(float(rss_peak_growth), float(rss_growth or 0.0))
        if growth > max_rss:
            errors.append(
                f"telemetry_rss_growth: peak_growth={int(growth)} max={max_rss}"
            )
    max_pss = int(sla.get("max_pss_growth_bytes", 96 * 1024 * 1024))
    pss_peak_growth = telemetry.get("pss_peak_growth_bytes")
    pss_growth = telemetry.get("pss_growth_bytes")
    if not _is_num(pss_peak_growth):
        errors.append("telemetry_pss_unavailable: PSS growth unavailable")
    else:
        growth = max(float(pss_peak_growth), float(pss_growth or 0.0))
        if growth > max_pss:
            errors.append(
                f"telemetry_pss_growth: peak_growth={int(growth)} max={max_pss}"
            )


def _scalar_metrics(raw_metrics: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for key, value in raw_metrics.items():
        if isinstance(value, (str, bool)) or _is_num(value) or value is None:
            out[key] = value
    return out


def _add_sample(samples: dict[str, list[float]], metric: str, value: Any) -> None:
    if _is_num(value):
        samples.setdefault(metric, []).append(float(value))


def _check_frame_proof(m: dict[str, Any], errors: list[str], *, require_checks: bool = True) -> None:
    mismatches = m.get("frame_hash_mismatches")
    if _is_num(mismatches) and float(mismatches) > 0:
        errors.append(f"frame_hash_mismatch: count={int(mismatches)}")
    if require_checks:
        checks = m.get("frame_hash_checks")
        if not _is_num(checks) or float(checks) <= 0:
            errors.append("no_frame_proof: decoded frame hashes were not verified")


def _evaluate_source_case(
    case_id: str,
    result: dict[str, Any],
    samples: dict[str, list[float]],
    sla: dict[str, Any],
    config: dict[str, Any],
    errors: list[str],
) -> None:
    defn = SOURCE_CASE_DEFS[case_id]
    video_case = defn["media"] == "video+audio"
    m = result.get("metrics") or {}
    open_samples = m.get("open_samples") or []
    if not isinstance(open_samples, list):
        open_samples = []
    cold = [s for s in open_samples if isinstance(s, dict) and s.get("mode") == "cold"]
    warm = [s for s in open_samples if isinstance(s, dict) and s.get("mode") == "warm"]
    expected = int(config.get("open_repeats", 1))
    if len(cold) < max(1, expected):
        errors.append(f"incomplete_open_samples: cold={len(cold)} expected>={expected}")
    if len(warm) < max(1, expected):
        errors.append(f"incomplete_open_samples: warm={len(warm)} expected>={expected}")

    for mode, group in (("cold", cold), ("warm", warm)):
        for idx, s in enumerate(group):
            for field in SOURCE_METRIC_SUFFIXES:
                val = s.get(field)
                if val is not None:
                    _add_sample(samples, f"{mode}_{field}", val)
            if s.get("frame_hash_mismatches", 0):
                errors.append(f"frame_hash_mismatch: {mode}[{idx}]")
            if s.get("frame_hash_ok") is False:
                errors.append(f"frame_hash_mismatch: {mode}[{idx}] first frame")
            if video_case:
                if s.get("ttff_ms") is None:
                    errors.append(f"missing_ttff: {mode}[{idx}]")
                if s.get("ttfa_ms") is None:
                    errors.append(f"missing_ttfa: {mode}[{idx}]")
                pts = s.get("first_video_pts")
                if not _is_num(pts) or abs(float(pts)) > 0.05:
                    errors.append(f"video_not_landed_at_zero: {mode}[{idx}] pts={pts!r}")
                if int(s.get("decoded_video_frames") or 0) < 1:
                    errors.append(f"no_decoded_video_frame: {mode}[{idx}]")
                if int(s.get("decoded_audio_chunks") or 0) < 1:
                    errors.append(f"no_decoded_audio: {mode}[{idx}]")
            else:
                if s.get("ttff_ms") is not None:
                    errors.append(f"audio_only_has_ttff: {mode}[{idx}]")
                if s.get("ttfa_ms") is None:
                    errors.append(f"missing_ttfa: {mode}[{idx}]")
                if int(s.get("decoded_video_frames") or 0) != 0:
                    errors.append(f"audio_only_decoded_video: {mode}[{idx}]")
                if int(s.get("decoded_audio_chunks") or 0) < 1:
                    errors.append(f"no_decoded_audio: {mode}[{idx}]")

    _check_frame_proof(m, errors, require_checks=video_case)

    def check_open_sla(mode: str, group: list[dict[str, Any]]) -> None:
        vals = [float(s["open_ms"]) for s in group if _is_num(s.get("open_ms"))]
        if not vals:
            return
        p95 = percentile(sorted(vals), 95.0)
        max_v = max(vals)
        if p95 > float(sla.get(f"{mode}_open_p95_ms", DEFAULT_SLA[f"{mode}_open_p95_ms"])):
            errors.append(f"{mode}_open_sla: p95={_round(p95)} max={sla[f'{mode}_open_p95_ms']}")
        if max_v > float(sla.get(f"{mode}_open_max_ms", DEFAULT_SLA[f"{mode}_open_max_ms"])):
            errors.append(f"{mode}_open_max_sla: max={_round(max_v)}")

    check_open_sla("cold", cold)
    check_open_sla("warm", warm)

    if case_id == "source_youtube_like":
        mid = m.get("midstream_refresh")
        if not isinstance(mid, dict):
            errors.append("midstream_refresh_missing: youtube refresh result absent")
        else:
            if int(mid.get("refresh_events") or 0) < 1:
                errors.append("midstream_refresh_not_triggered: refresh_events=0")
            if int(mid.get("http_403_count") or 0) < 1:
                errors.append("midstream_refresh_no_403: expected expired URL 403")
            if not mid.get("refresh_recovered"):
                errors.append("midstream_refresh_not_recovered: refresh did not recover")
            if int(mid.get("frames_after_refresh") or 0) < 1:
                errors.append("midstream_refresh_no_frames_after: frames_after_refresh=0")
            if _is_num(mid.get("refresh_recovery_ms")):
                _add_sample(samples, "midstream_refresh_recovery_ms", mid["refresh_recovery_ms"])
                if float(mid["refresh_recovery_ms"]) > float(
                    sla.get("midstream_refresh_recovery_ms", DEFAULT_SLA["midstream_refresh_recovery_ms"])
                ):
                    errors.append(
                        f"midstream_refresh_sla: recovery_ms={mid['refresh_recovery_ms']}"
                    )
            if _is_num(mid.get("refresh_recovery_sim_ms")):
                _add_sample(
                    samples, "midstream_refresh_recovery_sim_ms", mid["refresh_recovery_sim_ms"]
                )
            if _is_num(mid.get("refresh_recovery_real_ms")):
                _add_sample(
                    samples, "midstream_refresh_recovery_real_ms", mid["refresh_recovery_real_ms"]
                )
        if int(m.get("range_requests") or 0) < 1 or int(m.get("header_requests") or 0) < 1:
            errors.append("youtube_request_counter_missing: range/header counters zero")
    elif case_id == "source_rumble_hls":
        if int(m.get("playlist_requests") or 0) < 2:
            errors.append("rumble_hls_playlists_missing: expected master+media playlist requests")
        if int(m.get("byterange_requests") or 0) < 1:
            errors.append("rumble_hls_byterange_missing: expected HLS BYTERANGE range fetch")
    elif case_id == "source_rumble_progressive":
        if int(m.get("redirect_events") or 0) < 1:
            errors.append("rumble_progressive_redirect_missing: expected 302 hop")
        if int(m.get("range_requests") or 0) < 1:
            errors.append("rumble_progressive_range_missing: expected MP4 range fetch")
    elif case_id == "source_soundcloud_like":
        if int(m.get("header_requests") or 0) < 1 or int(m.get("range_requests") or 0) < 1:
            errors.append("soundcloud_request_counter_missing: header/range counters zero")
    elif case_id == "source_p2p_hyperblob":
        if int(m.get("block_requests") or 0) < 1 or int(m.get("range_requests") or 0) < 1:
            errors.append("p2p_block_counter_missing: loopback block counters zero")


def _evaluate_seek_case(
    m: dict[str, Any],
    samples: dict[str, list[float]],
    sla: dict[str, Any],
    config: dict[str, Any],
    errors: list[str],
) -> None:
    seek_samples = m.get("seek_samples") or []
    if not isinstance(seek_samples, list) or not seek_samples:
        errors.append("no_seek_samples: seek latency case produced no samples")
        seek_samples = []
    groups = {
        "cached_forward": 0,
        "cached_backward": 0,
        "uncached_forward": 0,
        "uncached_backward": 0,
    }
    for idx, s in enumerate(seek_samples):
        if not isinstance(s, dict):
            continue
        target = s.get("target_secs")
        pts = s.get("first_video_pts")
        audio = s.get("first_audio_pts")
        fetch_count = s.get("fetch_count")
        cached = _is_num(fetch_count) and float(fetch_count) == 0.0
        direction = "forward" if s.get("direction") == "forward" else "backward"
        key = f"{'cached' if cached else 'uncached'}_{direction}"
        groups[key] += 1
        for field in ("seek_ttff_ms", "seek_ttff_sim_ms", "seek_ttff_real_ms", "av_drift_ms"):
            _add_sample(samples, field, s.get(field))
        _add_sample(samples, "seek_cached_ms" if cached else "seek_uncached_ms", s.get("seek_ttff_ms"))
        _add_sample(samples, f"seek_{direction}_ms", s.get("seek_ttff_ms"))
        if s.get("stale_frame_bleed"):
            errors.append(
                f"stale_frame_bleed: idx={idx} target={target} pts={pts} landed_hint_diff_ms={s.get('landed_hint_diff_ms')}"
            )
        if not s.get("landing_within_gop"):
            errors.append(
                f"landing_outside_gop: idx={idx} target={target} pts={pts} err_ms={s.get('landing_error_ms')}"
            )
        if s.get("frame_hash_ok") is not True:
            errors.append(
                f"frame_hash_mismatch: idx={idx} target={target} frame_hash_ok={s.get('frame_hash_ok')!r}"
            )
        if not _is_num(audio):
            errors.append(f"missing_audio: idx={idx} target={target}")
        if _is_num(s.get("av_drift_ms")) and float(s["av_drift_ms"]) > float(
            sla.get("av_drift_max_ms", DEFAULT_SLA["av_drift_max_ms"])
        ):
            errors.append(
                f"av_drift_sla: idx={idx} target={target} drift_ms={s['av_drift_ms']}"
            )
        if _is_num(s.get("seek_ttff_ms")) and float(s["seek_ttff_ms"]) > float(
            sla.get("seek_ttff_max_ms", DEFAULT_SLA["seek_ttff_max_ms"])
        ):
            errors.append(
                f"seek_ttff_sla: idx={idx} target={target} ttff_ms={s['seek_ttff_ms']}"
            )
    for group, count in groups.items():
        if count < 1:
            errors.append(f"seek_group_missing: {group}")
    vals = [float(s["seek_ttff_ms"]) for s in seek_samples if _is_num(s.get("seek_ttff_ms"))]
    if vals:
        p95 = percentile(sorted(vals), 95.0)
        if p95 > float(sla.get("seek_ttff_p95_ms", DEFAULT_SLA["seek_ttff_p95_ms"])):
            errors.append(f"seek_ttff_p95_sla: p95={_round(p95)}")
        if max(vals) > float(sla.get("seek_ttff_max_ms", DEFAULT_SLA["seek_ttff_max_ms"])):
            errors.append(f"seek_ttff_max_sla: max={_round(max(vals))}")
    cached_vals = [
        float(s["seek_ttff_ms"])
        for s in seek_samples
        if _is_num(s.get("seek_ttff_ms")) and _is_num(s.get("fetch_count")) and s["fetch_count"] == 0
    ]
    uncached_vals = [
        float(s["seek_ttff_ms"])
        for s in seek_samples
        if _is_num(s.get("seek_ttff_ms")) and _is_num(s.get("fetch_count")) and s["fetch_count"] != 0
    ]
    if cached_vals and max(cached_vals) > float(
        sla.get("seek_cached_max_ms", DEFAULT_SLA["seek_cached_max_ms"])
    ):
        errors.append(f"seek_cached_max_sla: max={_round(max(cached_vals))}")
    if uncached_vals and max(uncached_vals) > float(
        sla.get("seek_uncached_max_ms", DEFAULT_SLA["seek_uncached_max_ms"])
    ):
        errors.append(f"seek_uncached_max_sla: max={_round(max(uncached_vals))}")
    _check_frame_proof(m, errors, require_checks=True)
    if int(m.get("decoded_video_frames") or 0) < 1:
        errors.append("no_decoded_video_frame: seek latency")


def _evaluate_storm_case(
    m: dict[str, Any],
    samples: dict[str, list[float]],
    sla: dict[str, Any],
    config: dict[str, Any],
    errors: list[str],
) -> None:
    compact = bool(config.get("compact"))
    targets = m.get("seek_targets") or []
    target_count = int(m.get("target_count") or len(targets) or 0)
    if compact:
        if target_count < 4:
            errors.append(f"storm_target_count_compact: count={target_count} expected>=4")
    else:
        min_targets = int(sla.get("min_storm_targets", 25))
        max_targets = int(sla.get("max_storm_targets", 50))
        if target_count < min_targets or target_count > max_targets:
            errors.append(
                f"storm_target_count: count={target_count} expected={min_targets}..{max_targets}"
            )
    if int(m.get("deadlocks") or 0) > 0:
        errors.append("deadlock_detected: storm reported deadlock")
    if m.get("step_budget_exceeded"):
        errors.append("step_budget_exceeded: storm exceeded operation budget")
    if m.get("hang_detected"):
        errors.append("hang_detected: storm reported hang")
    if int(m.get("stale_frame_bleed_count") or 0) > 0:
        errors.append(
            f"stale_frame_bleed: count={m.get('stale_frame_bleed_count')}"
        )
    if int(m.get("content_hash_mismatch_count") or 0) > 0:
        errors.append(
            f"content_hash_mismatch: count={m.get('content_hash_mismatch_count')}"
        )
    if not m.get("mid_open_preempted"):
        errors.append("mid_open_not_preempted: first seek did not preempt in-flight open")
    if not m.get("near_eof_seeked"):
        errors.append("near_eof_not_seeked: storm issued no near-EOF target")
    if not m.get("zero_target_issued"):
        errors.append("zero_target_not_seeked: storm issued no back-to-zero target")
    if not m.get("returned_to_zero"):
        errors.append("zero_target_not_completed: no completed seek landed at zero")

    completed = m.get("seek_samples") or []
    if not isinstance(completed, list) or not completed:
        errors.append("no_completed_seeks: storm produced no completed seek samples")
        completed = []
    latencies: list[float] = []
    for idx, s in enumerate(completed):
        if not isinstance(s, dict):
            continue
        _add_sample(samples, "storm_seek_ttff_ms", s.get("seek_ttff_ms"))
        _add_sample(samples, "storm_seek_sim_ms", s.get("seek_ttff_sim_ms"))
        _add_sample(samples, "storm_seek_real_ms", s.get("seek_ttff_real_ms"))
        if _is_num(s.get("seek_ttff_ms")):
            latencies.append(float(s["seek_ttff_ms"]))
        if s.get("stale_frame_bleed"):
            errors.append(
                f"stale_frame_bleed: completed idx={idx} target={s.get('target_secs')}"
            )
        if s.get("frame_hash_ok") is False:
            errors.append(
                f"frame_hash_mismatch: completed idx={idx} target={s.get('target_secs')}"
            )
        if not s.get("landing_within_gop"):
            errors.append(
                f"landing_outside_gop: completed idx={idx} target={s.get('target_secs')} pts={s.get('first_video_pts')}"
            )

    final_pts = m.get("final_first_video_pts")
    final_audio = m.get("final_first_audio_pts")
    if final_pts is None or final_audio is None:
        errors.append("final_target_missing: final seek frame/audio absent")
    else:
        if not m.get("final_landing_within_gop"):
            errors.append(
                f"final_target_outside_gop: target={m.get('final_target_secs')} pts={final_pts}"
            )
        if m.get("final_frame_hash_ok") is not True:
            errors.append(
                f"final_frame_hash_mismatch: target={m.get('final_target_secs')} pts={final_pts}"
            )
        if m.get("final_stale_frame_bleed"):
            errors.append("final_target_stale: final seek showed stale frame bleed")
        final_latency = m.get("final_latency_ms")
        if not _is_num(final_latency):
            errors.append("final_target_missing_latency: final seek latency absent")
        else:
            _add_sample(samples, "storm_final_latency_ms", final_latency)
            if float(final_latency) > float(
                sla.get("storm_final_latency_ms", DEFAULT_SLA["storm_final_latency_ms"])
            ):
                errors.append(f"final_target_sla: latency_ms={final_latency}")
        if _is_num(m.get("final_av_drift_ms")):
            _add_sample(samples, "storm_final_av_drift_ms", m["final_av_drift_ms"])
            if float(m["final_av_drift_ms"]) > float(
                sla.get("av_drift_max_ms", DEFAULT_SLA["av_drift_max_ms"])
            ):
                errors.append(f"final_av_drift_sla: drift_ms={m['final_av_drift_ms']}")

    max_lat = m.get("max_seek_latency_ms")
    if not _is_num(max_lat) and latencies:
        max_lat = max(latencies)
    if _is_num(max_lat):
        _add_sample(samples, "storm_max_seek_latency_ms", max_lat)
        if float(max_lat) > float(
            sla.get("storm_max_seek_latency_ms", DEFAULT_SLA["storm_max_seek_latency_ms"])
        ):
            errors.append(f"storm_seek_latency_sla: max_ms={max_lat}")
    _check_frame_proof(m, errors, require_checks=True)
    if int(m.get("decoded_video_frames") or 0) < 1:
        errors.append("no_decoded_video_frame: chaos seek storm")


def _evaluate_open_close_case(
    m: dict[str, Any],
    samples: dict[str, list[float]],
    sla: dict[str, Any],
    config: dict[str, Any],
    errors: list[str],
) -> None:
    compact = bool(config.get("compact"))
    cycle_count = int(m.get("cycle_count") or len(m.get("cycles") or []) or 0)
    if compact:
        if cycle_count < 4:
            errors.append(f"open_close_cycle_count_compact: count={cycle_count} expected>=4")
    else:
        minimum = int(sla.get("min_open_close_cycles", 25))
        if cycle_count < minimum:
            errors.append(f"open_close_cycle_count: count={cycle_count} expected>={minimum}")
    cancel_counts = m.get("cancel_counts") or {}
    for point in ("mid_resolve", "mid_headers", "mid_first_frame", "mid_seek"):
        if int(cancel_counts.get(point) or 0) < 1:
            errors.append(f"cancel_point_missing: {point}")
    sources = set(m.get("sources_cycled") or [])
    for family in ("youtube", "rumble", "soundcloud", "p2p"):
        if family not in sources:
            errors.append(f"source_family_missing: {family}")
    if int(m.get("zombie_audio_chunks") or 0) > 0:
        errors.append(f"zombie_audio: chunks={m.get('zombie_audio_chunks')}")
    if int(m.get("zombie_video_frames") or 0) > 0:
        errors.append(f"zombie_video: frames={m.get('zombie_video_frames')}")
    if int(m.get("active_sockets_end") or 0) != 0:
        errors.append(f"socket_leak: active_sockets_end={m.get('active_sockets_end')}")
    if int(m.get("in_flight_requests_end") or 0) != 0:
        errors.append(
            f"inflight_request_leak: in_flight_requests_end={m.get('in_flight_requests_end')}"
        )
    if int(m.get("decoder_sessions_end") or 0) > 0 or int(m.get("leaked_sessions") or 0) > 0:
        errors.append(
            f"decoder_leak: decoder_sessions_end={m.get('decoder_sessions_end')} leaked_sessions={m.get('leaked_sessions')}"
        )
    if int(m.get("open_fds_internal_end") or 0) > 0:
        errors.append(f"fd_leak_internal: open_fds_end={m.get('open_fds_internal_end')}")
    if not m.get("final_playback_ok"):
        errors.append("final_playback_failed: clean final playback did not complete")
    if int(m.get("final_frames_decoded") or 0) < 1:
        errors.append("final_playback_no_frames: no decoded video after switch storm")
    if int(m.get("final_audio_chunks") or 0) < 1:
        errors.append("final_audio_missing: no decoded audio after switch storm")
    if m.get("final_frame_hash_ok") is not True:
        errors.append(
            f"final_frame_hash_mismatch: final_frame_hash_ok={m.get('final_frame_hash_ok')!r}"
        )
    if int(m.get("final_frame_hash_mismatches") or 0) > 0:
        errors.append(
            f"final_frame_hash_mismatch: count={m.get('final_frame_hash_mismatches')}"
        )
    if int(m.get("frame_hash_mismatches") or 0) > 0:
        errors.append(f"frame_hash_mismatch: count={m.get('frame_hash_mismatches')}")
    _check_frame_proof(m, errors, require_checks=True)
    for field, metric in (
        ("final_open_ms", "chaos_final_open_ms"),
        ("final_ttff_ms", "chaos_final_ttff_ms"),
        ("final_ttfa_ms", "chaos_final_ttfa_ms"),
        ("final_open_sim_ms", "chaos_final_open_sim_ms"),
        ("final_open_real_ms", "chaos_final_open_real_ms"),
    ):
        _add_sample(samples, metric, m.get(field))


def _evaluate_stall_case(
    m: dict[str, Any],
    samples: dict[str, list[float]],
    sla: dict[str, Any],
    errors: list[str],
) -> None:
    if int(m.get("stall_events") or 0) < 1:
        errors.append("stall_not_triggered: stall_events=0")
    if not m.get("stall_recovered"):
        errors.append("stall_not_recovered: stall recovery did not complete")
    if int(m.get("refresh_events") or 0) < 1:
        errors.append("refresh_not_triggered: refresh_events=0")
    if int(m.get("refresh_http_403_count") or 0) < 1:
        errors.append("refresh_403_not_observed: expired URL 403 not observed")
    if not m.get("refresh_recovered"):
        errors.append("refresh_not_recovered: URL refresh did not recover")
    if int(m.get("throttle_events") or 0) < 1:
        errors.append("throttle_not_triggered: post-stall throttle not applied")
    if int(m.get("frame_hash_mismatches") or 0) > 0:
        errors.append(f"frame_hash_mismatch: count={m.get('frame_hash_mismatches')}")
    _check_frame_proof(m, errors, require_checks=True)
    if int(m.get("frames_after_recovery") or 0) < 1:
        errors.append("recovery_no_frames: no decoded frames after recovery")
    if int(m.get("final_frames_decoded") or 0) < 1:
        errors.append("no_decoded_video_frame: stall/refresh case")
    for field in (
        "stall_recovery_ms",
        "stall_recovery_sim_ms",
        "stall_recovery_real_ms",
        "refresh_recovery_ms",
        "refresh_recovery_sim_ms",
        "refresh_recovery_real_ms",
        "total_dropped_frames",
        "stall_dropped_frames",
        "refresh_dropped_frames",
    ):
        _add_sample(samples, field, m.get(field))
    stall_ms = m.get("stall_recovery_ms")
    if _is_num(stall_ms) and float(stall_ms) > float(
        sla.get("stall_recovery_ms", DEFAULT_SLA["stall_recovery_ms"])
    ):
        errors.append(f"stall_recovery_sla: recovery_ms={stall_ms}")
    refresh_ms = m.get("refresh_recovery_ms")
    if _is_num(refresh_ms) and float(refresh_ms) > float(
        sla.get("refresh_recovery_ms", DEFAULT_SLA["refresh_recovery_ms"])
    ):
        errors.append(f"refresh_recovery_sla: recovery_ms={refresh_ms}")
    dropped = m.get("total_dropped_frames")
    max_dropped = int(sla.get("max_total_dropped_frames", DEFAULT_SLA["max_total_dropped_frames"]))
    if not _is_num(dropped):
        errors.append("dropped_frames_not_measured: total_dropped_frames absent")
    else:
        if float(dropped) > max_dropped:
            errors.append(f"dropped_frames_exceeded: dropped={dropped} max={max_dropped}")
        if float(dropped) <= 0:
            errors.append("dropped_frames_not_measured: total_dropped_frames=0")
    if m.get("stall_recovered") and int(m.get("stall_dropped_frames") or 0) < 1:
        errors.append("stall_dropped_not_measured: stall_dropped_frames=0")
    if m.get("refresh_recovered") and int(m.get("refresh_dropped_frames") or 0) < 1:
        errors.append("refresh_dropped_not_measured: refresh_dropped_frames=0")


def evaluate_trial(
    case_id: str,
    result: dict[str, Any] | None,
    telemetry: dict[str, Any] | None,
    *,
    config: dict[str, Any] | None = None,
    sla: dict[str, Any] | None = None,
    engine_sha256: str | None = None,
    fixture_shas: dict[str, str] | None = None,
    timed_out: bool = False,
    timeout_ms: float | None = None,
    driver_errors: list[str] | None = None,
) -> dict[str, Any]:
    """Evaluate one driver result against the Milestone 1 hard assertions."""
    cfg = dict(config or {})
    slas = dict(DEFAULT_SLA)
    if sla:
        slas.update(sla)
    errors: list[str] = []
    samples: dict[str, list[float]] = {}
    raw_metrics: dict[str, Any] = {}

    if timed_out:
        detail = f"exceeded {timeout_ms}ms" if timeout_ms is not None else "timeout"
        errors.append(f"driver_timeout: {detail}")
    elif not isinstance(result, dict):
        errors.append("driver_missing_result: driver produced no JSON result")
    else:
        raw_metrics = result.get("metrics") or {}
        if not isinstance(raw_metrics, dict):
            raw_metrics = {}
        if result.get("ok") is False:
            for derr in result.get("errors") or []:
                errors.append(f"driver_error: {derr}")
        for derr in driver_errors or []:
            errors.append(f"driver_error: {derr}")
        proof = result.get("proof") or {}
        if engine_sha256:
            if proof.get("engine_sha256") != engine_sha256:
                errors.append(
                    f"engine_sha_mismatch: proof={proof.get('engine_sha256')!r} expected={engine_sha256!r}"
                )
        if fixture_shas:
            video_sha = fixture_shas.get("video")
            audio_sha = fixture_shas.get("audio")
            if video_sha and proof.get("video_fixture_sha256") != video_sha:
                errors.append("fixture_sha_mismatch: video fixture hash mismatch")
            if audio_sha and proof.get("audio_fixture_sha256") not in (None, audio_sha):
                errors.append("fixture_sha_mismatch: audio fixture hash mismatch")
            if audio_sha and case_id == "source_soundcloud_like" and proof.get("audio_fixture_sha256") != audio_sha:
                errors.append("fixture_sha_mismatch: audio fixture hash missing")

        if case_id in SOURCE_CASES:
            _evaluate_source_case(case_id, result, samples, slas, cfg, errors)
        elif case_id == "seek_latency":
            _evaluate_seek_case(raw_metrics, samples, slas, cfg, errors)
        elif case_id == "chaos_seek_storm":
            _evaluate_storm_case(raw_metrics, samples, slas, cfg, errors)
        elif case_id == "chaos_open_close":
            _evaluate_open_close_case(raw_metrics, samples, slas, cfg, errors)
        elif case_id == "network_stall_refresh":
            _evaluate_stall_case(raw_metrics, samples, slas, errors)
        else:
            errors.append(f"unknown_case: {case_id}")

    if result is None or not isinstance(result, dict):
        for derr in driver_errors or []:
            errors.append(f"driver_error: {derr}")
    _check_telemetry(case_id, telemetry, slas, errors)
    deduped_errors = list(dict.fromkeys(errors))
    metrics = _scalar_metrics(raw_metrics) if raw_metrics else {}
    metrics["error_count"] = len(deduped_errors)
    return {
        "ok": len(deduped_errors) == 0,
        "errors": deduped_errors,
        "samples": {k: [_round(v, 6) for v in vals] for k, vals in samples.items() if vals},
        "metrics": metrics,
    }


def build_summary_rows(trials: list[dict[str, Any]]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    seen_cases: list[str] = []
    for trial in sorted(trials, key=lambda t: int(t.get("pair_index", 0))):
        case = str(trial.get("case"))
        if case not in seen_cases:
            seen_cases.append(case)
    for case in seen_cases:
        case_trials = [t for t in trials if t.get("case") == case and not t.get("warmup")]
        metric_names: set[str] = set()
        for trial in case_trials:
            samples = trial.get("samples") or {}
            if isinstance(samples, dict):
                metric_names.update(samples.keys())
        for metric in sorted(metric_names):
            values: list[float] = []
            for trial in case_trials:
                samples = trial.get("samples") or {}
                vals = samples.get(metric) if isinstance(samples, dict) else None
                if isinstance(vals, list):
                    values.extend(float(v) for v in vals if _is_num(v))
            stats = summarize_samples(values)
            if stats is None:
                continue
            spec = metric_spec(metric)
            rows.append(
                {
                    "kind": "playback",
                    "case": case,
                    "metric": metric,
                    "unit": spec["unit"],
                    "direction": spec["direction"],
                    "stats": stats,
                    "tolerance": spec["tolerance"],
                }
            )
    return rows


def _approx_same(a: Any, b: Any, tol: float = 1e-4, path: str = "") -> list[str]:
    if isinstance(a, bool) or isinstance(b, bool):
        return [] if a is b else [f"{path}: {a!r} != {b!r}"]
    if _is_num(a) and _is_num(b):
        if math.isclose(float(a), float(b), rel_tol=tol, abs_tol=tol):
            return []
        return [f"{path}: stored {a} != recomputed {b}"]
    if type(a) is not type(b):
        return [f"{path}: type {type(a).__name__} != {type(b).__name__}"]
    if isinstance(a, dict):
        errs: list[str] = []
        for key in sorted(set(a.keys()) | set(b.keys())):
            if key not in a or key not in b:
                errs.append(f"{path}.{key}: missing key")
            else:
                errs.extend(_approx_same(a[key], b[key], tol=tol, path=f"{path}.{key}"))
        return errs
    if isinstance(a, list):
        if len(a) != len(b):
            return [f"{path}: list length {len(a)} != {len(b)}"]
        errs: list[str] = []
        for idx, (av, bv) in enumerate(zip(a, b)):
            errs.extend(_approx_same(av, bv, tol=tol, path=f"{path}[{idx}]"))
        return errs
    return [] if a == b else [f"{path}: stored {a!r} != recomputed {b!r}"]


def validate_playback_structure(record: dict[str, Any]) -> list[str]:
    """Validate a playback-kind BENCH.v1 record (backwards-compatible extension)."""
    errors: list[str] = []
    if not isinstance(record, dict):
        return ["record must be a JSON object"]
    required_top = (
        "schema_version",
        "run_id",
        "created_utc",
        "profile",
        "outcome",
        "plan",
        "builds",
        "target",
        "fixtures",
        "trials",
        "summary",
        "artifacts",
        "playback",
    )
    for key in required_top:
        if key not in record:
            errors.append(f"missing top-level field: {key}")
    if record.get("schema_version") != 1:
        errors.append(f"schema_version must be 1, got {record.get('schema_version')!r}")
    if record.get("kind") != "playback":
        errors.append("kind must be 'playback'")
    if record.get("profile") not in PLAYBACK_PROFILES:
        errors.append(f"invalid playback profile: {record.get('profile')!r}")
    if record.get("outcome") not in ("passed", "failed", "invalid", "aborted"):
        errors.append(f"invalid outcome: {record.get('outcome')!r}")
    if not isinstance(record.get("run_id"), str) or not str(record.get("run_id")).strip():
        errors.append("run_id must be a non-empty string")
    if not isinstance(record.get("created_utc"), str) or not str(record.get("created_utc")).strip():
        errors.append("created_utc must be a non-empty string")

    plan = record.get("plan")
    if not isinstance(plan, dict):
        errors.append("plan must be an object")
    else:
        for key in ("sha256", "seed", "pairs", "order", "warmups", "cases", "exclusion_rules"):
            if key not in plan:
                errors.append(f"plan missing field: {key}")
        if not _is_hex64(plan.get("sha256")):
            errors.append("plan.sha256 must be a 64-char lowercase hex string")
        elif plan["sha256"] != plan_sha256(plan):
            errors.append("plan.sha256 mismatch with canonical plan contents")
        if not _is_int(plan.get("seed")):
            errors.append("plan.seed must be an integer")
        cases = plan.get("cases")
        if (
            not isinstance(cases, list)
            or not cases
            or any(not isinstance(c, str) or any(c not in PLAYBACK_CASES for c in [c]) for c in cases)
        ):
            errors.append("plan.cases must be known playback case IDs")
        if isinstance(cases, list) and len(set(cases)) != len(cases):
            errors.append("plan.cases must not contain duplicates")
        pairs_decl = plan.get("pairs")
        order = plan.get("order")
        if not _is_int(pairs_decl) or pairs_decl < 1:
            errors.append("plan.pairs must be an integer >= 1")
        if not isinstance(order, list) or not order:
            errors.append("plan.order must be a non-empty array")
        else:
            if _is_int(pairs_decl) and len(order) != pairs_decl:
                errors.append(f"plan.order length {len(order)} != plan.pairs {pairs_decl}")
            for idx, entry in enumerate(order):
                if not isinstance(entry, dict):
                    errors.append(f"plan.order[{idx}] must be an object")
                    continue
                if not _is_int(entry.get("pair_index")) or entry["pair_index"] < 0:
                    errors.append(f"plan.order[{idx}].pair_index invalid")
                arms = entry.get("arms")
                if not isinstance(arms, list) or not arms or any(a not in ("js", "rust", "wasm") for a in arms):
                    errors.append(f"plan.order[{idx}].arms must contain valid arms")
                elif len(set(arms)) != len(arms):
                    errors.append(f"plan.order[{idx}].arms duplicated")
        ex = plan.get("exclusion_rules")
        if not isinstance(ex, dict) or ex.get("drop_silently") is not False:
            errors.append("plan.exclusion_rules.drop_silently must be false")
        if isinstance(cases, list) and _is_int(pairs_decl) and pairs_decl != len(cases):
            errors.append("plan.pairs must equal number of playback cases")

    builds = record.get("builds")
    if not isinstance(builds, dict):
        errors.append("builds must be an object")
    else:
        for arm in ("js", "rust", "wasm"):
            if arm not in builds:
                errors.append(f"builds missing '{arm}'")
        for arm, b in builds.items():
            if not isinstance(b, dict):
                errors.append(f"builds.{arm} must be an object")
                continue
            for key in (
                "present", "shas", "dirty", "lock_sha256", "runtime",
                "toolchain", "build_argv", "features", "artifact_sha256",
            ):
                if key not in b:
                    errors.append(f"builds.{arm} missing field: {key}")
        wasm = builds.get("wasm")
        if isinstance(wasm, dict):
            if wasm.get("present") is not True:
                errors.append("builds.wasm.present must be true")
            if not _is_hex64(wasm.get("artifact_sha256")):
                errors.append("builds.wasm.artifact_sha256 must be 64-char hex")

    target = record.get("target")
    if not isinstance(target, dict):
        errors.append("target must be an object")
    else:
        for key in (
            "host", "kernel", "cpu", "ram_bytes", "filesystem",
            "affinity", "network", "thermal_policy", "telemetry_artifact",
        ):
            if key not in target:
                errors.append(f"target missing field: {key}")

    fixtures = record.get("fixtures")
    fixtures_by_id: dict[str, dict[str, Any]] = {}
    if not isinstance(fixtures, list) or not fixtures:
        errors.append("fixtures must be a non-empty array")
    else:
        for idx, fx in enumerate(fixtures):
            if not isinstance(fx, dict):
                errors.append(f"fixtures[{idx}] must be an object")
                continue
            if not isinstance(fx.get("id"), str) or not fx["id"].strip():
                errors.append(f"fixtures[{idx}].id must be a non-empty string")
            else:
                fixtures_by_id[fx["id"]] = fx
            if not _is_int(fx.get("bytes")) or fx["bytes"] <= 0:
                errors.append(f"fixtures[{idx}].bytes must be positive integer")
            if not _is_hex64(fx.get("sha256")):
                errors.append(f"fixtures[{idx}].sha256 must be 64-char hex")
            if not _is_int(fx.get("seed")):
                errors.append(f"fixtures[{idx}].seed must be integer")
            if not isinstance(fx.get("generator"), str) or not fx["generator"].strip():
                errors.append(f"fixtures[{idx}].generator must be non-empty")
            if not isinstance(fx.get("path"), str) or not fx["path"].strip():
                errors.append(f"fixtures[{idx}].path must be non-empty")
    if fixtures and not any(fx.get("id") == "synthetic_av_v1" for fx in fixtures if isinstance(fx, dict)):
        errors.append("fixtures must include synthetic_av_v1")
    if fixtures and not any(fx.get("id") == "synthetic_audio_v1" for fx in fixtures if isinstance(fx, dict)):
        errors.append("fixtures must include synthetic_audio_v1")

    playback = record.get("playback")
    if not isinstance(playback, dict):
        errors.append("playback must be an object")
    else:
        for key in (
            "harness", "driver", "source_model", "profile_config", "config",
            "network_profile", "seed", "slas", "gate_passed",
        ):
            if key not in playback:
                errors.append(f"playback missing field: {key}")
        if not isinstance(playback.get("gate_passed"), bool):
            errors.append("playback.gate_passed must be boolean")
        if not isinstance(playback.get("config"), dict):
            errors.append("playback.config must be object")
        if not isinstance(playback.get("slas"), dict):
            errors.append("playback.slas must be object")

    trials = record.get("trials")
    cases_list = plan.get("cases") if isinstance(plan, dict) and isinstance(plan.get("cases"), list) else []
    if not isinstance(trials, list) or not trials:
        errors.append("trials must be a non-empty array")
    else:
        seen_cases: list[str] = []
        for idx, trial in enumerate(trials):
            if not isinstance(trial, dict):
                errors.append(f"trials[{idx}] must be object")
                continue
            for key in (
                "kind", "trial_id", "pair_index", "order_in_pair", "arm", "case",
                "warmup", "started_utc", "ok", "excluded", "errors", "metrics",
                "samples", "proof",
            ):
                if key not in trial:
                    errors.append(f"trials[{idx}] missing field: {key}")
            if trial.get("kind") != "playback":
                errors.append(f"trials[{idx}].kind must be 'playback'")
            if trial.get("arm") != "wasm":
                errors.append(f"trials[{idx}].arm must be 'wasm'")
            case = trial.get("case")
            if cases_list and case not in cases_list:
                errors.append(f"trials[{idx}].case {case!r} not in plan.cases")
            if case in PLAYBACK_CASES:
                seen_cases.append(case)
            else:
                errors.append(f"trials[{idx}].case unknown: {case!r}")
            if not isinstance(trial.get("ok"), bool):
                errors.append(f"trials[{idx}].ok must be bool")
            if not isinstance(trial.get("errors"), list) or any(not isinstance(e, str) for e in trial.get("errors") or []):
                errors.append(f"trials[{idx}].errors must be array of strings")
            if not isinstance(trial.get("samples"), dict):
                errors.append(f"trials[{idx}].samples must be object")
            proof = trial.get("proof")
            if not isinstance(proof, dict):
                errors.append(f"trials[{idx}].proof must be object")
            else:
                if not _is_hex64(proof.get("engine_sha256")):
                    errors.append(f"trials[{idx}].proof.engine_sha256 invalid")
                for fkey in ("video_fixture_sha256", "audio_fixture_sha256"):
                    if fkey in proof and proof[fkey] is not None and not _is_hex64(proof[fkey]):
                        errors.append(f"trials[{idx}].proof.{fkey} invalid")
                if "raw_result" not in proof:
                    errors.append(f"trials[{idx}].proof.raw_result missing")
                if "telemetry" not in proof or not isinstance(proof.get("telemetry"), dict):
                    errors.append(f"trials[{idx}].proof.telemetry missing/invalid")
                if not isinstance(proof.get("timeout", False), bool):
                    errors.append(f"trials[{idx}].proof.timeout must be bool")
        if cases_list and seen_cases:
            missing = [c for c in cases_list if c not in seen_cases]
            if missing:
                errors.append(f"trials missing cases: {missing}")

    summary = record.get("summary")
    if not isinstance(summary, list):
        errors.append("summary must be an array")
    else:
        for idx, row in enumerate(summary):
            if not isinstance(row, dict):
                errors.append(f"summary[{idx}] must be object")
                continue
            for key in ("kind", "case", "metric", "unit", "direction", "stats", "tolerance"):
                if key not in row:
                    errors.append(f"summary[{idx}] missing field: {key}")
            if row.get("kind") != "playback":
                errors.append(f"summary[{idx}].kind must be 'playback'")
            if row.get("direction") not in ("higher_is_better", "lower_is_better"):
                errors.append(f"summary[{idx}].direction invalid")
            if row.get("tolerance") not in ("tight", "loose", "none"):
                errors.append(f"summary[{idx}].tolerance invalid")
            if not isinstance(row.get("stats"), dict):
                errors.append(f"summary[{idx}].stats must be object")

    artifacts = record.get("artifacts")
    if not isinstance(artifacts, list):
        errors.append("artifacts must be an array")
    else:
        for idx, art in enumerate(artifacts):
            if not isinstance(art, dict):
                errors.append(f"artifacts[{idx}] must be object")
                continue
            for key in ("kind", "path", "sha256", "bytes"):
                if key not in art:
                    errors.append(f"artifacts[{idx}] missing field: {key}")
            if not _is_hex64(art.get("sha256")):
                errors.append(f"artifacts[{idx}].sha256 invalid")
            if not _is_int(art.get("bytes")) or art["bytes"] < 0:
                errors.append(f"artifacts[{idx}].bytes invalid")

    # Cross-check fixture ids against builds/engine proof when possible.
    wasm_build = builds.get("wasm") if isinstance(builds, dict) else None
    if isinstance(wasm_build, dict) and _is_hex64(wasm_build.get("artifact_sha256")) and isinstance(trials, list):
        for trial in trials:
            if isinstance(trial, dict) and isinstance(trial.get("proof"), dict):
                if trial["proof"].get("engine_sha256") != wasm_build["artifact_sha256"]:
                    errors.append(
                        f"trial {trial.get('trial_id')}: engine_sha256 != builds.wasm.artifact_sha256"
                    )
    return errors


def verify_playback_record(record: dict[str, Any]) -> dict[str, Any]:
    errors = validate_playback_structure(record)
    if errors:
        return {"ok": False, "errors": list(dict.fromkeys(errors)), "gates": {}}
    plan = record["plan"]
    playback = record["playback"]
    cfg = playback.get("config") or {}
    slas = playback.get("slas") or DEFAULT_SLA
    wasm_sha = record["builds"]["wasm"]["artifact_sha256"]
    fixtures = record.get("fixtures") or []
    fixture_shas = {
        "video": next((f.get("sha256") for f in fixtures if isinstance(f, dict) and f.get("id") == "synthetic_av_v1"), None),
        "audio": next((f.get("sha256") for f in fixtures if isinstance(f, dict) and f.get("id") == "synthetic_audio_v1"), None),
    }
    gates = {
        "engine_proof": True,
        "fixture_proof": True,
        "all_cases_ok": True,
        "summary_recomputed": True,
        "outcome_passed": True,
        "baseline_ok": True,
    }
    if record.get("outcome") != "passed":
        gates["outcome_passed"] = False
        errors.append(f"record outcome is {record.get('outcome')!r}, expected 'passed'")
    if playback.get("gate_passed") is not True:
        gates["outcome_passed"] = False
        errors.append("playback.gate_passed must be true for a passed record")
    baseline = playback.get("baseline_check")
    if isinstance(baseline, dict) and baseline.get("ok") is not True:
        gates["baseline_ok"] = False
        for berr in baseline.get("errors") or []:
            errors.append(f"baseline: {berr}")
    trials = record.get("trials") or []
    cases = list(plan.get("cases") or [])
    measured = [t for t in trials if not t.get("warmup")]
    if len(measured) != len(cases):
        gates["all_cases_ok"] = False
        errors.append(f"measured trials {len(measured)} != plan.cases {len(cases)}")
    for idx, trial in enumerate(sorted(measured, key=lambda t: int(t.get("pair_index", 0)))):
        if int(trial.get("pair_index", -1)) != idx:
            gates["all_cases_ok"] = False
            errors.append(f"trial {trial.get('trial_id')}: pair_index not contiguous at {idx}")
        if not trial.get("ok") or trial.get("errors"):
            gates["all_cases_ok"] = False
            errors.append(
                f"trial {trial.get('case')}: stored ok={trial.get('ok')} errors={trial.get('errors')}"
            )
        proof = trial.get("proof") or {}
        telemetry = proof.get("telemetry")
        raw_result = proof.get("raw_result")
        recomputed = evaluate_trial(
            str(trial.get("case")),
            raw_result if isinstance(raw_result, dict) else None,
            telemetry,
            config=cfg,
            sla=slas,
            engine_sha256=wasm_sha,
            fixture_shas=fixture_shas,
            timed_out=bool(proof.get("timeout")),
            timeout_ms=proof.get("timeout_ms"),
        )
        if recomputed["ok"] != trial.get("ok"):
            gates["all_cases_ok"] = False
            errors.append(f"trial {trial.get('case')}: ok mismatch stored={trial.get('ok')} recomputed={recomputed['ok']}")
        if recomputed["errors"] != trial.get("errors"):
            gates["all_cases_ok"] = False
            errors.append(f"trial {trial.get('case')}: errors mismatch stored={trial.get('errors')} recomputed={recomputed['errors']}")
        sample_errs = _approx_same(trial.get("samples"), recomputed["samples"], tol=1e-4, path=f"trial[{trial.get('case')}].samples")
        if sample_errs:
            gates["summary_recomputed"] = False
            errors.extend(sample_errs)
        metric_errs = _approx_same(trial.get("metrics"), recomputed["metrics"], tol=1e-4, path=f"trial[{trial.get('case')}].metrics")
        if metric_errs:
            gates["all_cases_ok"] = False
            errors.extend(metric_errs)
        if proof.get("engine_sha256") != wasm_sha:
            gates["engine_proof"] = False
            errors.append(f"trial {trial.get('case')}: engine proof hash mismatch")
        if fixture_shas["video"] and proof.get("video_fixture_sha256") != fixture_shas["video"]:
            gates["fixture_proof"] = False
            errors.append(f"trial {trial.get('case')}: video fixture proof hash mismatch")
        if trial.get("case") == "source_soundcloud_like" and fixture_shas["audio"] and proof.get("audio_fixture_sha256") != fixture_shas["audio"]:
            gates["fixture_proof"] = False
            errors.append(f"trial {trial.get('case')}: audio fixture proof hash mismatch")

    recomputed_summary = build_summary_rows(trials)
    summary_errs = _approx_same(record.get("summary"), recomputed_summary, tol=1e-3, path="summary")
    if summary_errs:
        gates["summary_recomputed"] = False
        errors.extend(summary_errs)
    deduped = list(dict.fromkeys(errors))
    return {
        "ok": len(deduped) == 0 and all(gates.values()),
        "profile": record.get("profile"),
        "strict_full_mode": True,
        "gates": gates,
        "errors": deduped,
    }


def build_baseline(record: dict[str, Any]) -> dict[str, Any]:
    """Extract a neutral, committable baseline from a passed playback record."""
    summary_rows = record.get("summary") or []
    cases: dict[str, dict[str, Any]] = {}
    for row in summary_rows:
        if row.get("tolerance") not in ("tight", "loose"):
            continue
        stats = row.get("stats") or {}
        case = str(row.get("case"))
        cases.setdefault(case, {})[row["metric"]] = {
            "unit": row.get("unit"),
            "direction": row.get("direction"),
            "tolerance": row.get("tolerance"),
            "n": stats.get("n"),
            "p50": stats.get("p50"),
            "p95": stats.get("p95"),
            "max": stats.get("max"),
        }
    fixtures = record.get("fixtures") or []
    video_sha = next((f.get("sha256") for f in fixtures if isinstance(f, dict) and f.get("id") == "synthetic_av_v1"), None)
    audio_sha = next((f.get("sha256") for f in fixtures if isinstance(f, dict) and f.get("id") == "synthetic_audio_v1"), None)
    playback = record.get("playback") or {}
    return {
        "schema": "PEARTUBE_PLAYBACK_BASELINE.v1",
        "profile": record.get("profile"),
        "seed": (record.get("plan") or {}).get("seed"),
        "network_profile": playback.get("network_profile"),
        "engine": "web/assets/peartube_web.wasm",
        "engine_sha256": (record.get("builds") or {}).get("wasm", {}).get("artifact_sha256"),
        "fixtures": {
            "synthetic_av_v1": video_sha,
            "synthetic_audio_v1": audio_sha,
        },
        "reference_host": "single-tenant offline reference host (8-core x86_64)",
        "tolerances": record.get("playback", {}).get("tolerances") or DEFAULT_TOLERANCES,
        "cases": cases,
    }


def compare_to_baseline(
    summary_rows: list[dict[str, Any]],
    baseline: dict[str, Any],
    tolerances: dict[str, dict[str, float]] | None = None,
) -> dict[str, Any]:
    """Check latency metrics against a committed baseline with explicit tolerances."""
    tols = tolerances or baseline.get("tolerances") or DEFAULT_TOLERANCES
    current: dict[tuple[str, str], dict[str, Any]] = {}
    for row in summary_rows:
        if isinstance(row, dict):
            current[(str(row.get("case")), str(row.get("metric")))] = row
    errors: list[str] = []
    comparisons: list[dict[str, Any]] = []
    baseline_cases = baseline.get("cases") or {}
    for case in sorted(baseline_cases.keys()):
        metrics = baseline_cases.get(case) or {}
        for metric in sorted(metrics.keys()):
            base = metrics[metric]
            if not isinstance(base, dict):
                continue
            row = current.get((case, metric))
            if row is None:
                errors.append(f"baseline_missing_current_metric: {case}:{metric}")
                comparisons.append({"case": case, "metric": metric, "passed": False, "reason": "missing current metric"})
                continue
            stats = row.get("stats") or {}
            tol_class = base.get("tolerance") or row.get("tolerance") or "loose"
            tol = tols.get(tol_class) or DEFAULT_TOLERANCES.get(tol_class) or DEFAULT_TOLERANCES["loose"]
            entry = {"case": case, "metric": metric, "tolerance_class": tol_class, "checks": []}
            metric_ok = True
            for stat in ("p50", "p95", "max"):
                bval = base.get(stat)
                cval = stats.get(stat)
                if not _is_num(bval) or not _is_num(cval):
                    continue
                rel = float(tol.get(f"{stat}_rel", 1.0))
                abs_ms = float(tol.get(f"{stat}_abs_ms", 0.0))
                limit = float(bval) * rel + abs_ms
                passed = float(cval) <= limit
                entry["checks"].append(
                    {
                        "stat": stat,
                        "baseline": _round(float(bval)),
                        "current": _round(float(cval)),
                        "limit": _round(limit),
                        "passed": passed,
                    }
                )
                if not passed:
                    metric_ok = False
                    errors.append(
                        f"baseline_regression: {case}:{metric}:{stat}: current={_round(float(cval))} limit={_round(limit)} baseline={_round(float(bval))}"
                    )
            entry["passed"] = metric_ok
            comparisons.append(entry)
    return {
        "ok": len(errors) == 0,
        "baseline_profile": baseline.get("profile"),
        "baseline_engine_sha256": baseline.get("engine_sha256"),
        "tolerances": tols,
        "comparisons": comparisons,
        "errors": errors,
    }


def judge_control(control: dict[str, Any], evaluation: dict[str, Any]) -> dict[str, Any]:
    """Judge a positive or negative control result against its expected outcome."""
    expect_fail = bool(control.get("expect_fail"))
    expected_error = control.get("expected_error")
    errors = list(evaluation.get("errors") or [])
    ok = bool(evaluation.get("ok"))
    if expect_fail:
        matched = bool(expected_error) and error_has_code(errors, str(expected_error))
        passed = (not ok) and matched
        reason = (
            "expected failure detected"
            if passed
            else (
                f"harness passed unexpectedly (expected {expected_error})"
                if ok
                else f"failed without expected error {expected_error!r}; got {errors}"
            )
        )
    else:
        passed = ok and not errors
        reason = "positive control passed" if passed else f"positive control failed: {errors}"
    return {
        "expect_fail": expect_fail,
        "expected_error": expected_error,
        "observed_ok": ok,
        "matched_expected_error": bool(expected_error) and error_has_code(errors, str(expected_error)) if expect_fail else None,
        "passed": passed,
        "reason": reason,
    }
