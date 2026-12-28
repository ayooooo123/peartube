"""Milestone 1 deterministic offline playback & chaos benchmark case definitions.

The playback harness reuses the existing `bench/` framework: it records
BENCH.v1 documents, uses `bench/netlab/profiles.json` for deterministic RTT /
jitter / loss latency profiles, samples engine process-tree telemetry with
`bench.lib.telemetry`, and drives the shipped `web/assets/peartube_web.wasm`
player engine through its real C ABI.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any

PLAYBACK_PROFILES = (
    "playback-pr",
    "playback-nightly",
    "playback-control",
)

PLAYBACK_CASES: tuple[str, ...] = (
    "source_youtube_like",
    "source_rumble_hls",
    "source_rumble_progressive",
    "source_soundcloud_like",
    "source_p2p_hyperblob",
    "seek_latency",
    "chaos_seek_storm",
    "chaos_open_close",
    "network_stall_refresh",
)

SOURCE_CASES: tuple[str, ...] = PLAYBACK_CASES[:5]
CHAOS_CASES: tuple[str, ...] = ("chaos_seek_storm", "chaos_open_close")

SOURCE_CASE_DEFS: dict[str, dict[str, Any]] = {
    "source_youtube_like": {
        "kind": "youtube",
        "variant": "dash",
        "media": "video+audio",
        "family": "youtube-like",
    },
    "source_rumble_hls": {
        "kind": "rumble",
        "variant": "hls",
        "media": "video+audio",
        "family": "rumble-like",
    },
    "source_rumble_progressive": {
        "kind": "rumble",
        "variant": "progressive_redirect",
        "media": "video+audio",
        "family": "rumble-like",
    },
    "source_soundcloud_like": {
        "kind": "soundcloud",
        "variant": "range_audio",
        "media": "audio",
        "family": "soundcloud-like",
    },
    "source_p2p_hyperblob": {
        "kind": "p2p",
        "variant": "hyperblob_loopback",
        "media": "video+audio",
        "family": "p2p-hyperblob",
    },
}

DEFAULT_SEED = 20261222
DEFAULT_NETWORK_PROFILE = "clean_wan"
DEFAULT_DURATION_S = 12
DEFAULT_STALL_MS = 500.0
DEFAULT_REFRESH_MS = 200.0
DEFAULT_THROTTLE_MBIT = 20.0
DEFAULT_THROTTLE_AFTER_MS = 800.0
DEFAULT_GOP_TOLERANCE_MS = 1100.0

DEFAULT_SLA: dict[str, float] = {
    "cold_open_p95_ms": 2500.0,
    "cold_open_max_ms": 4500.0,
    "warm_open_p95_ms": 2500.0,
    "warm_open_max_ms": 4500.0,
    "midstream_refresh_recovery_ms": 2500.0,
    "seek_ttff_p95_ms": 2500.0,
    "seek_ttff_max_ms": 4500.0,
    "seek_cached_max_ms": 2500.0,
    "seek_uncached_max_ms": 5000.0,
    "av_drift_max_ms": 250.0,
    "storm_final_latency_ms": 3500.0,
    "storm_max_seek_latency_ms": 5000.0,
    "stall_recovery_ms": 2500.0,
    "refresh_recovery_ms": 2500.0,
    "max_total_dropped_frames": 30,
    "max_rss_growth_bytes": 128 * 1024 * 1024,
    "max_pss_growth_bytes": 128 * 1024 * 1024,
    "max_fd_delta": 2,
    "min_storm_targets": 25,
    "max_storm_targets": 50,
    "min_open_close_cycles": 25,
}

# Baseline latency tolerances. Deterministic virtual-network latency (`*_sim_ms`)
# is tight; total latency (including Wasm decode) is loose so a GitHub-hosted
# ubuntu-latest runner can be compared against the reference-host baseline while
# still failing order-of-magnitude regressions.
DEFAULT_TOLERANCES: dict[str, dict[str, float]] = {
    "tight": {
        "p50_rel": 1.25,
        "p95_rel": 1.25,
        "max_rel": 1.25,
        "p50_abs_ms": 10.0,
        "p95_abs_ms": 10.0,
        "max_abs_ms": 15.0,
    },
    "loose": {
        "p50_rel": 4.0,
        "p95_rel": 4.5,
        "max_rel": 5.0,
        "p50_abs_ms": 120.0,
        "p95_abs_ms": 180.0,
        "max_abs_ms": 300.0,
    },
}

_BASE_CONFIG: dict[str, Any] = {
    "duration_s": DEFAULT_DURATION_S,
    "open_repeats": 5,
    "chaos_seeks": 30,
    "chaos_opens": 28,
    "chaos_final_target": 3.2,
    "stall_ms": DEFAULT_STALL_MS,
    "refresh_ms": DEFAULT_REFRESH_MS,
    "throttle_mbit": DEFAULT_THROTTLE_MBIT,
    "throttle_after_ms": DEFAULT_THROTTLE_AFTER_MS,
    "gop_tolerance_ms": DEFAULT_GOP_TOLERANCE_MS,
    "compact": False,
    "faults": [],
}


def profile_config(profile: str) -> dict[str, Any]:
    """Return deterministic per-profile driver config (no host-specific input)."""
    if profile not in PLAYBACK_PROFILES:
        raise ValueError(f"unknown playback profile: {profile!r}")
    cfg = dict(_BASE_CONFIG)
    if profile == "playback-pr":
        cfg.update(
            {
                "open_repeats": 5,
                "chaos_seeks": 30,
                "chaos_opens": 28,
                "compact": False,
            }
        )
    elif profile == "playback-nightly":
        cfg.update(
            {
                "open_repeats": 8,
                "chaos_seeks": 40,
                "chaos_opens": 32,
                "compact": False,
            }
        )
    else:
        cfg.update(
            {
                "open_repeats": 1,
                "chaos_seeks": 8,
                "chaos_opens": 10,
                "seek_targets": [5.5, 5.75],
                "compact": True,
            }
        )
    return cfg


def default_sla() -> dict[str, float]:
    return dict(DEFAULT_SLA)


def default_tolerances() -> dict[str, dict[str, float]]:
    return {k: dict(v) for k, v in DEFAULT_TOLERANCES.items()}


@dataclass(frozen=True)
class ControlDef:
    name: str
    case: str
    faults: tuple[str, ...]
    expect_fail: bool
    expected_error: str | None
    timeout_s: float = 45.0
    description: str = ""


CONTROL_DEFS: tuple[ControlDef, ...] = (
    ControlDef(
        name="positive_chaos_open_close",
        case="chaos_open_close",
        faults=(),
        expect_fail=False,
        expected_error=None,
        description="Clean compact open/close storm must pass all resource assertions.",
    ),
    ControlDef(
        name="positive_chaos_seek_storm",
        case="chaos_seek_storm",
        faults=(),
        expect_fail=False,
        expected_error=None,
        description="Clean compact seek storm must land on target with pristine frame hashes.",
    ),
    ControlDef(
        name="positive_network_stall_refresh",
        case="network_stall_refresh",
        faults=(),
        expect_fail=False,
        expected_error=None,
        description="Stall + URL refresh recovery must pass cleanly.",
    ),
    ControlDef(
        name="negative_stale_frame_bleed",
        case="seek_latency",
        faults=("stale-frame",),
        expect_fail=True,
        expected_error="stale_frame_bleed",
        description="A stale pre-seek frame emitted as the first seek frame must fail.",
    ),
    ControlDef(
        name="negative_final_target",
        case="chaos_seek_storm",
        faults=("final-target",),
        expect_fail=True,
        expected_error="final_target",
        description="A final seek landing on the wrong frame/content must fail.",
    ),
    ControlDef(
        name="negative_deadlock_timeout",
        case="chaos_seek_storm",
        faults=("hang",),
        expect_fail=True,
        expected_error="driver_timeout",
        timeout_s=10.0,
        description="A hung engine must be killed by the runner timeout and fail.",
    ),
    ControlDef(
        name="negative_fd_leak",
        case="chaos_open_close",
        faults=("fd-leak",),
        expect_fail=True,
        expected_error="telemetry_fd_leak",
        description="Leaked fixture descriptors must be caught by /proc fd telemetry.",
    ),
    ControlDef(
        name="negative_rss_leak",
        case="chaos_open_close",
        faults=("rss-leak",),
        expect_fail=True,
        expected_error="telemetry_rss_growth",
        description="Retained RSS bloat must be caught by process-tree telemetry.",
    ),
    ControlDef(
        name="negative_zombie_audio",
        case="chaos_open_close",
        faults=("zombie-audio",),
        expect_fail=True,
        expected_error="zombie_audio",
        description="Audio emitted after cancel must fail the zombie-audio assertion.",
    ),
    ControlDef(
        name="negative_decoder_leak",
        case="chaos_open_close",
        faults=("decoder-leak",),
        expect_fail=True,
        expected_error="decoder_leak",
        description="Skipped decoder close must fail the decoder-session assertion.",
    ),
    ControlDef(
        name="negative_refresh_failure",
        case="network_stall_refresh",
        faults=("refresh-fail",),
        expect_fail=True,
        expected_error="refresh_not_recovered",
        description="A permanent 403 refresh failure must fail refresh-recovery assertions.",
    ),
)


def build_driver_config(
    profile: str,
    *,
    faults: list[str] | tuple[str, ...] = (),
    overrides: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cfg = profile_config(profile)
    if overrides:
        cfg.update(overrides)
    cfg["faults"] = list(faults)
    return cfg


def build_plan(
    *,
    mode: str,
    case: str | None,
    profile_name: str,
    seed: int = DEFAULT_SEED,
    network_profile: str = DEFAULT_NETWORK_PROFILE,
    wasm_path: str = "web/assets/peartube_web.wasm",
    video_fixture: dict[str, Any] | None = None,
    audio_fixture: dict[str, Any] | None = None,
    reference_path: str | None = None,
    config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    plan: dict[str, Any] = {
        "mode": mode,
        "profile_name": profile_name,
        "seed": int(seed),
        "network_profile": network_profile,
        "wasm_path": wasm_path,
        "video_fixture": video_fixture or {},
        "audio_fixture": audio_fixture or {},
        "config": config or {},
    }
    if case is not None:
        plan["case"] = case
    if reference_path is not None:
        plan["reference_path"] = reference_path
    return plan
