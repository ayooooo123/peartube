"""BENCH.v1 schema validation, summary recomputation, and benchmark-vet auditor.

Zero third-party dependencies: validates the structural contract defined in
`bench/schema/BENCH.v1.json`, recomputes every summary statistic independently
from raw trial rows, checks differential parity across arms, and audits all 7
`benchmark-vet` gates.
"""

from __future__ import annotations

import math
import re
from datetime import datetime
from typing import Any

from bench.lib.stats import (
    DEFAULT_BOOTSTRAP_RESAMPLES,
    cliffs_delta,
    paired_log_ratio_bootstrap_ci,
    plan_sha256,
    summarize_samples,
    wilcoxon_signed_rank,
)
from bench.lib.verifier import verifier_source_sha256

HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
CONTENT_RANGE_RE = re.compile(r"^bytes (\d+)-(\d+)/(\d+)$")

SUMMARY_METRICS: tuple[tuple[str, str, str], ...] = (
    ("goodput_mbps", "MB/s", "higher_is_better"),
    ("mid80_goodput_mbps", "MB/s", "higher_is_better"),
    ("ttfb_ms", "ms", "lower_is_better"),
    ("elapsed_s", "s", "lower_is_better"),
    ("cpu_s_per_gib", "cpu-s/GiB", "lower_is_better"),
)

REQUIRED_TOP_LEVEL = (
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
)

BENCHMARK_VET_GATES = (
    "limiter_telemetry",
    "fair_parity",
    "caps_and_throttling",
    "zero_silent_errors",
    "statistical_rigor",
    "end_to_end_relevance",
    "work_executed_proof",
)


def _is_hex64(value: Any) -> bool:
    return isinstance(value, str) and bool(HEX64_RE.match(value))


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _parse_iso_utc(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        return None


def _primary_fixture(record: dict[str, Any]) -> dict[str, Any] | None:
    fixtures = record.get("fixtures")
    if isinstance(fixtures, list) and fixtures and isinstance(fixtures[0], dict):
        return fixtures[0]
    return None


def validate_record_structure(record: dict[str, Any]) -> list[str]:
    """Validate required fields and types against the BENCH.v1.json contract."""
    errors: list[str] = []
    if not isinstance(record, dict):
        return ["record must be a JSON object"]
    if record.get("kind") == "playback":
        from bench.lib.playback_eval import validate_playback_structure

        return validate_playback_structure(record)

    for key in REQUIRED_TOP_LEVEL:
        if key not in record:
            errors.append(f"missing top-level field: {key}")
    if record.get("schema_version") != 1:
        errors.append(f"schema_version must be 1, got {record.get('schema_version')!r}")
    if record.get("profile") not in ("nuc-smoke", "nuc-full", "pixel5a"):
        errors.append(f"invalid profile: {record.get('profile')!r}")
    if record.get("outcome") not in ("passed", "failed", "invalid", "aborted"):
        errors.append(f"invalid outcome: {record.get('outcome')!r}")

    plan = record.get("plan")
    if not isinstance(plan, dict):
        errors.append("plan must be an object")
    else:
        for key in ("sha256", "seed", "pairs", "order", "warmups", "cases", "exclusion_rules"):
            if key not in plan:
                errors.append(f"plan missing field: {key}")
        if not _is_hex64(plan.get("sha256")):
            errors.append("plan.sha256 must be a 64-char lowercase hex string")
        else:
            expected_hash = plan_sha256(plan)
            if plan["sha256"] != expected_hash:
                errors.append(
                    f"plan.sha256 mismatch: stored {plan['sha256']} != computed {expected_hash}"
                )
        ex = plan.get("exclusion_rules")
        if not isinstance(ex, dict) or ex.get("drop_silently") is not False:
            errors.append("plan.exclusion_rules.drop_silently must be false")

        cases = plan.get("cases")
        if (
            not isinstance(cases, list)
            or len(cases) == 0
            or any(not isinstance(c, str) or not c.strip() for c in cases)
        ):
            errors.append("plan.cases must be a non-empty array of non-empty strings")
        elif len(set(cases)) != len(cases):
            errors.append("plan.cases must not contain duplicate case IDs")

        pairs_decl = plan.get("pairs")
        order = plan.get("order")
        if not _is_int(pairs_decl) or pairs_decl < 1:
            errors.append("plan.pairs must be an integer >= 1")
        if not isinstance(order, list) or len(order) == 0:
            errors.append("plan.order must be a non-empty array")
        else:
            if _is_int(pairs_decl) and len(order) != pairs_decl:
                errors.append(
                    f"plan.order length {len(order)} != plan.pairs {pairs_decl}"
                )
            seen_pair_indices: set[int] = set()
            for idx, entry in enumerate(order):
                if not isinstance(entry, dict):
                    errors.append(f"plan.order[{idx}] must be an object")
                    continue
                p_idx = entry.get("pair_index")
                if not _is_int(p_idx) or p_idx < 0:
                    errors.append(f"plan.order[{idx}].pair_index must be an integer >= 0")
                elif p_idx in seen_pair_indices:
                    errors.append(f"plan.order[{idx}].pair_index {p_idx} is duplicated")
                else:
                    seen_pair_indices.add(p_idx)
                arms = entry.get("arms")
                if (
                    not isinstance(arms, list)
                    or len(arms) == 0
                    or any(a not in ("js", "rust") for a in arms)
                ):
                    errors.append(f"plan.order[{idx}].arms must be a non-empty array of 'js'/'rust'")
                elif len(set(arms)) != len(arms):
                    errors.append(f"plan.order[{idx}].arms must not contain duplicate arms")

    builds = record.get("builds")
    if not isinstance(builds, dict) or "js" not in builds or "rust" not in builds:
        errors.append("builds must contain 'js' and 'rust'")
    else:
        for arm in ("js", "rust"):
            b = builds[arm]
            if not isinstance(b, dict):
                errors.append(f"builds.{arm} must be an object")
                continue
            for key in (
                "present", "shas", "dirty", "lock_sha256", "runtime",
                "toolchain", "build_argv", "features", "artifact_sha256",
            ):
                if key not in b:
                    errors.append(f"builds.{arm} missing field: {key}")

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
    if not isinstance(fixtures, list) or len(fixtures) == 0:
        errors.append("fixtures must be a non-empty array")
    else:
        for idx, fx in enumerate(fixtures):
            if not isinstance(fx, dict):
                errors.append(f"fixtures[{idx}] must be an object")
                continue
            if not isinstance(fx.get("id"), str) or not fx["id"].strip():
                errors.append(f"fixtures[{idx}].id must be a non-empty string")
            if not _is_int(fx.get("bytes")) or fx["bytes"] <= 0:
                errors.append(f"fixtures[{idx}].bytes must be a positive integer")
            if not _is_hex64(fx.get("sha256")):
                errors.append(f"fixtures[{idx}].sha256 must be 64-char hex")
            if not _is_int(fx.get("seed")):
                errors.append(f"fixtures[{idx}].seed must be an integer")
            if not isinstance(fx.get("generator"), str) or not fx["generator"].strip():
                errors.append(f"fixtures[{idx}].generator must be a non-empty string")
            if not isinstance(fx.get("path"), str) or not fx["path"].strip():
                errors.append(f"fixtures[{idx}].path must be a non-empty string")

    trials = record.get("trials")
    if not isinstance(trials, list):
        errors.append("trials must be an array")
    if not isinstance(record.get("summary"), list):
        errors.append("summary must be an array")
    if not isinstance(record.get("artifacts"), list):
        errors.append("artifacts must be an array")

    return errors


def check_trial_proof(
    trial: dict[str, Any],
    *,
    expected_verifier_sha256: str | None = None,
    fixture: dict[str, Any] | None = None,
) -> list[str]:
    """Validate one trial's external proof block against both itself and the authoritative fixture."""
    errors: list[str] = []
    tid = trial.get("trial_id", "?")
    proof = trial.get("proof")
    if not isinstance(proof, dict):
        return [f"trial {tid}: missing proof object"]

    vsha = proof.get("verifier_sha256")
    if not _is_hex64(vsha):
        errors.append(f"trial {tid}: invalid proof.verifier_sha256")
    elif expected_verifier_sha256 and vsha != expected_verifier_sha256:
        errors.append(
            f"trial {tid}: proof.verifier_sha256 {vsha} != current verifier {expected_verifier_sha256}"
        )

    if proof.get("http_status") != 206:
        errors.append(f"trial {tid}: proof.http_status={proof.get('http_status')} != 206")

    exp_range = proof.get("expected_content_range")
    act_range = proof.get("content_range")
    if act_range != exp_range:
        errors.append(
            f"trial {tid}: content_range {act_range!r} != {exp_range!r}"
        )
    exp_b = proof.get("expected_bytes")
    act_b = proof.get("actual_bytes")
    if not _is_int(exp_b) or exp_b <= 0 or act_b != exp_b:
        errors.append(f"trial {tid}: actual_bytes={act_b} != expected_bytes={exp_b}")

    if isinstance(exp_range, str):
        m = CONTENT_RANGE_RE.match(exp_range)
        if not m:
            errors.append(f"trial {tid}: malformed expected_content_range {exp_range!r}")
        elif _is_int(exp_b):
            r_start, r_end, r_total = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if r_end < r_start or (r_end - r_start + 1) != exp_b or r_end >= r_total:
                errors.append(
                    f"trial {tid}: expected_content_range {exp_range!r} inconsistent with expected_bytes={exp_b}"
                )
    else:
        errors.append(f"trial {tid}: expected_content_range must be a string")

    exp_sha = proof.get("expected_sha256")
    act_sha = proof.get("actual_sha256")
    if not _is_hex64(exp_sha) or act_sha != exp_sha:
        errors.append(f"trial {tid}: actual_sha256={act_sha!r} != expected_sha256={exp_sha!r}")

    # Cross-check against authoritative fixture so self-reported proof expectations cannot be spoofed.
    if fixture is not None:
        fix_bytes = fixture.get("bytes")
        fix_sha = fixture.get("sha256")
        if _is_int(fix_bytes) and fix_bytes > 0:
            fix_range = f"bytes 0-{fix_bytes - 1}/{fix_bytes}"
            if exp_b != fix_bytes or act_b != fix_bytes:
                errors.append(
                    f"trial {tid}: proof bytes ({act_b}/{exp_b}) != fixture bytes {fix_bytes}"
                )
            if exp_range != fix_range or act_range != fix_range:
                errors.append(
                    f"trial {tid}: proof range ({act_range!r}/{exp_range!r}) != fixture range {fix_range!r}"
                )
            metric_bytes = (trial.get("metrics") or {}).get("bytes")
            if metric_bytes != fix_bytes:
                errors.append(
                    f"trial {tid}: metrics.bytes={metric_bytes} != fixture bytes {fix_bytes}"
                )
            parity = trial.get("parity") or {}
            if parity.get("canonical_status") != 206:
                errors.append(
                    f"trial {tid}: parity.canonical_status={parity.get('canonical_status')} != 206"
                )
            if parity.get("canonical_range") != fix_range:
                errors.append(
                    f"trial {tid}: parity.canonical_range={parity.get('canonical_range')!r} != {fix_range!r}"
                )
        if _is_hex64(fix_sha):
            if exp_sha != fix_sha or act_sha != fix_sha:
                errors.append(
                    f"trial {tid}: proof sha256 ({act_sha!r}/{exp_sha!r}) != fixture sha256 {fix_sha!r}"
                )

    rx_delta = proof.get("peer_rx_delta_bytes")
    if not _is_int(rx_delta) or rx_delta <= 0:
        errors.append(f"trial {tid}: peer_rx_delta_bytes={rx_delta} must be > 0")

    if proof.get("positive_control_ok") is not True:
        errors.append(f"trial {tid}: positive_control_ok is not True")

    neg = proof.get("negative_controls")
    if not isinstance(neg, dict):
        errors.append(f"trial {tid}: missing negative_controls")
    else:
        if neg.get("seeder_offline_rejected") is not True:
            errors.append(f"trial {tid}: negative control seeder_offline_rejected is not True")
        if neg.get("wrong_hash_rejected") is not True:
            errors.append(f"trial {tid}: negative control wrong_hash_rejected is not True")

    return errors


def check_differential_parity(trials: list[dict[str, Any]]) -> list[str]:
    """Check canonical status/range/headers equality and FD/drop invariants across trials."""
    errors: list[str] = []
    measured = [t for t in trials if not t.get("warmup")]
    by_case: dict[str, list[dict[str, Any]]] = {}
    for t in measured:
        by_case.setdefault(t["case"], []).append(t)

    for case, case_trials in by_case.items():
        ref_status = None
        ref_range = None
        ref_headers = None
        ref_sha = None
        for t in case_trials:
            tid = t.get("trial_id", "?")
            parity = t.get("parity") or {}
            if parity.get("fd_leak_ok") is not True:
                errors.append(f"parity[{case}] trial {tid}: fd_leak_ok is False")
            if parity.get("silent_drop_ok") is not True:
                errors.append(f"parity[{case}] trial {tid}: silent_drop_ok is False")
            if not t.get("ok"):
                continue
            status = parity.get("canonical_status")
            crange = parity.get("canonical_range")
            cheaders = parity.get("canonical_headers")
            sha = (t.get("proof") or {}).get("actual_sha256")
            if ref_status is None:
                ref_status, ref_range, ref_headers, ref_sha = status, crange, cheaders, sha
            else:
                if status != ref_status:
                    errors.append(
                        f"parity[{case}] trial {tid}: canonical_status {status} != {ref_status}"
                    )
                if crange != ref_range:
                    errors.append(
                        f"parity[{case}] trial {tid}: canonical_range {crange!r} != {ref_range!r}"
                    )
                if cheaders != ref_headers:
                    errors.append(
                        f"parity[{case}] trial {tid}: canonical_headers {cheaders} != {ref_headers}"
                    )
                if sha != ref_sha:
                    errors.append(
                        f"parity[{case}] trial {tid}: actual_sha256 {sha} != {ref_sha}"
                    )
    return errors


def evaluate_benchmark_vet(
    record: dict[str, Any],
    *,
    case: str,
    require_full_pairs: bool = True,
    expected_verifier_sha256: str | None = None,
) -> tuple[dict[str, bool], list[str]]:
    """Evaluate all 7 benchmark-vet gates for one case and return (gates, reasons)."""
    reasons: list[str] = []
    plan = record.get("plan") or {}
    builds = record.get("builds") or {}
    ex_rules = plan.get("exclusion_rules") or {}
    measured = [
        t for t in (record.get("trials") or [])
        if not t.get("warmup") and t.get("case") == case
    ]

    # 1. limiter_telemetry
    lim_ok = len(measured) > 0
    for t in measured:
        if not isinstance(t.get("host_pre"), dict) or not isinstance(t.get("host_post"), dict):
            lim_ok = False
            reasons.append(f"limiter_telemetry: trial {t.get('trial_id')} missing host_pre/post")
        if "busy" not in (t.get("host_pre") or {}) or "load1" not in (t.get("host_pre") or {}):
            lim_ok = False
            reasons.append(f"limiter_telemetry: trial {t.get('trial_id')} missing busy/load1")
        if not isinstance(t.get("throttle_delta"), dict):
            lim_ok = False
            reasons.append(f"limiter_telemetry: trial {t.get('trial_id')} missing throttle_delta")

    # 2. fair_parity (Bare not Node; Rust release build when present; bound artifact digests; both arms for strict full)
    fair_ok = True
    js_build = builds.get("js") or {}
    rust_build = builds.get("rust") or {}
    if js_build.get("present"):
        runtime = str(js_build.get("runtime") or "").lower()
        if "bare" not in runtime or "node" in runtime:
            fair_ok = False
            reasons.append(f"fair_parity: JS arm runtime must be pinned Bare, got {runtime!r}")
        if not _is_hex64(js_build.get("artifact_sha256")):
            fair_ok = False
            reasons.append("fair_parity: JS arm missing valid 64-char artifact_sha256")
    if rust_build.get("present"):
        argv = [str(a) for a in (rust_build.get("build_argv") or [])]
        features = [str(f).lower() for f in (rust_build.get("features") or [])]
        if "--debug" in argv or "debug" in features:
            fair_ok = False
            reasons.append("fair_parity: Rust arm must not use debug build")
        if not _is_hex64(rust_build.get("artifact_sha256")):
            fair_ok = False
            reasons.append("fair_parity: Rust arm missing valid 64-char artifact_sha256")
    if require_full_pairs and not (js_build.get("present") and rust_build.get("present")):
        fair_ok = False
        reasons.append("fair_parity: full A/B verification requires both js and rust builds")

    # 3. caps_and_throttling
    caps_ok = len(measured) > 0
    max_temp = float(ex_rules.get("max_start_temp_c", 75.0))
    max_pair_delta = float(ex_rules.get("max_pair_temp_delta_c", 3.0))
    max_throttle = int(ex_rules.get("max_throttle_delta", 0))
    pair_temps: dict[int, list[float]] = {}
    for t in measured:
        tid = t.get("trial_id")
        td = t.get("throttle_delta") or {}
        if td.get("supported"):
            pkg_d = td.get("package") or 0
            core_d = td.get("core") or 0
            if pkg_d > max_throttle or core_d > max_throttle:
                caps_ok = False
                reasons.append(
                    f"caps_and_throttling: trial {tid} thermal throttle delta pkg={pkg_d}, core={core_d}"
                )
        temp_s = t.get("thermal_c_start")
        if _is_finite_number(temp_s):
            if float(temp_s) >= max_temp:
                caps_ok = False
                reasons.append(f"caps_and_throttling: trial {tid} start temp {temp_s}C >= {max_temp}C")
            pair_temps.setdefault(int(t.get("pair_index", 0)), []).append(float(temp_s))
        gov = (t.get("host_pre") or {}).get("governor") or {}
        if gov.get("supported") and not gov.get("governor_match"):
            caps_ok = False
            reasons.append(f"caps_and_throttling: trial {tid} mismatched CPU governors")
    for p_idx, temps in pair_temps.items():
        if len(temps) >= 2 and (max(temps) - min(temps)) > max_pair_delta:
            caps_ok = False
            reasons.append(
                f"caps_and_throttling: pair {p_idx} temp spread {max(temps) - min(temps):.2f}C > {max_pair_delta}C"
            )

    # 4. zero_silent_errors (exact observed execution order, zero silent drops, clean warmups/outcome, complete/consistent FD telemetry)
    zero_err_ok = len(measured) > 0
    if record.get("outcome") != "passed":
        zero_err_ok = False
        reasons.append(
            f"zero_silent_errors: record outcome is {record.get('outcome')!r}, expected 'passed'"
        )
    max_fd_leak = int(ex_rules.get("max_fd_leak", 2))
    planned_seq = [
        (int(entry["pair_index"]), pos, arm)
        for entry in (plan.get("order") or [])
        for pos, arm in enumerate(entry.get("arms", []))
    ]
    observed_seq = [
        (t.get("pair_index"), t.get("order_in_pair"), t.get("arm"))
        for t in measured
    ]
    if observed_seq != planned_seq:
        zero_err_ok = False
        reasons.append(
            f"zero_silent_errors: observed trial order {observed_seq} != planned order {planned_seq}"
        )

    def _check_fd_telemetry(trial_obj: dict[str, Any], label: str) -> None:
        nonlocal zero_err_ok
        m = trial_obj.get("metrics") or {}
        fd_s = m.get("fd_start")
        fd_e = m.get("fd_end")
        fd_d = m.get("fd_delta")
        if not (_is_int(fd_s) and _is_int(fd_e) and _is_int(fd_d)):
            zero_err_ok = False
            reasons.append(
                f"zero_silent_errors: {label} missing integer FD telemetry "
                f"(fd_start={fd_s!r}, fd_end={fd_e!r}, fd_delta={fd_d!r})"
            )
            return
        if fd_s < 0 or fd_e < 0:
            zero_err_ok = False
            reasons.append(
                f"zero_silent_errors: {label} negative FD count (fd_start={fd_s}, fd_end={fd_e})"
            )
            return
        if fd_d != (fd_e - fd_s):
            zero_err_ok = False
            reasons.append(
                f"zero_silent_errors: {label} inconsistent fd_delta={fd_d} != fd_end({fd_e}) - fd_start({fd_s})"
            )
            return
        if fd_d > max_fd_leak:
            zero_err_ok = False
            reasons.append(
                f"zero_silent_errors: {label} fd_delta={fd_d} > max_fd_leak={max_fd_leak}"
            )

    warmups = [
        t for t in (record.get("trials") or [])
        if t.get("warmup") and t.get("case") == case
    ]
    planned_warmups = int(plan.get("warmups", 0))
    planned_arms_set = {
        arm for entry in (plan.get("order") or []) for arm in entry.get("arms", [])
    }
    if planned_warmups > 0 and len(warmups) != planned_warmups * len(planned_arms_set):
        zero_err_ok = False
        reasons.append(
            f"zero_silent_errors: observed warmups {len(warmups)} != planned "
            f"{planned_warmups * len(planned_arms_set)}"
        )
    for wt in warmups:
        wtid = wt.get("trial_id")
        if not wt.get("ok") or wt.get("errors"):
            zero_err_ok = False
            reasons.append(
                f"zero_silent_errors: warmup trial {wtid} failed (ok={wt.get('ok')}, errors={wt.get('errors')})"
            )
        wparity = wt.get("parity") or {}
        if wparity.get("fd_leak_ok") is not True or wparity.get("silent_drop_ok") is not True:
            zero_err_ok = False
            reasons.append(
                f"zero_silent_errors: warmup trial {wtid} failed fd_leak_ok or silent_drop_ok"
            )
        _check_fd_telemetry(wt, f"warmup trial {wtid}")

    prev_started: datetime | None = None
    for t in measured:
        tid = t.get("trial_id")
        started_dt = _parse_iso_utc(t.get("started_utc"))
        if started_dt is None:
            zero_err_ok = False
            reasons.append(f"zero_silent_errors: trial {tid} has invalid started_utc {t.get('started_utc')!r}")
        elif prev_started is not None and started_dt < prev_started:
            zero_err_ok = False
            reasons.append(
                f"zero_silent_errors: trial {tid} started_utc {t.get('started_utc')} precedes prior trial"
            )
        if started_dt is not None:
            prev_started = started_dt

        if not t.get("ok"):
            zero_err_ok = False
            reasons.append(f"zero_silent_errors: trial {tid} ok=False ({t.get('errors')})")
        if t.get("excluded"):
            zero_err_ok = False
            reasons.append(f"zero_silent_errors: trial {tid} excluded ({t.get('exclusion_reason')})")
        parity = t.get("parity") or {}
        if parity.get("fd_leak_ok") is not True or parity.get("silent_drop_ok") is not True:
            zero_err_ok = False
            reasons.append(f"zero_silent_errors: trial {tid} failed fd_leak_ok or silent_drop_ok")
        _check_fd_telemetry(t, f"trial {tid}")

    # 5. statistical_rigor (>= 6 counterbalanced AB/BA pairs in observed execution order, zero unpaired slots, complete per-pair metrics)
    pairs_map: dict[int, dict[str, dict[str, Any]]] = {}
    duplicate_pair_arm = False
    for t in measured:
        if t.get("ok") and not t.get("excluded"):
            p_idx = int(t["pair_index"])
            arm = str(t["arm"])
            pair_bucket = pairs_map.setdefault(p_idx, {})
            if arm in pair_bucket:
                duplicate_pair_arm = True
                reasons.append(f"statistical_rigor: duplicate valid trial for pair {p_idx} arm {arm}")
            pair_bucket[arm] = t
    valid_pairs = [
        (p_idx, p) for p_idx, p in sorted(pairs_map.items()) if "js" in p and "rust" in p
    ]

    plan_blocks = [tuple(entry.get("arms", [])) for entry in (plan.get("order") or [])]
    plan_ab = sum(1 for b in plan_blocks if b == ("js", "rust"))
    plan_ba = sum(1 for b in plan_blocks if b == ("rust", "js"))
    plan_all_paired = (plan_ab + plan_ba) == len(plan_blocks)
    plan_counterbalanced = (
        plan_all_paired
        and plan_ab > 0
        and plan_ba > 0
        and abs(plan_ab - plan_ba) <= 1
    )

    obs_ab = 0
    obs_ba = 0
    obs_order_valid = (observed_seq == planned_seq) and not duplicate_pair_arm
    for p_idx, pair in valid_pairs:
        js_pos = pair["js"].get("order_in_pair")
        rust_pos = pair["rust"].get("order_in_pair")
        if (js_pos, rust_pos) == (0, 1):
            obs_ab += 1
        elif (js_pos, rust_pos) == (1, 0):
            obs_ba += 1
        else:
            obs_order_valid = False
            reasons.append(
                f"statistical_rigor: pair {p_idx} invalid observed order_in_pair "
                f"(js={js_pos!r}, rust={rust_pos!r})"
            )
    all_observed_paired = (
        len(pairs_map) == len(valid_pairs)
        and len(valid_pairs) == len(plan_blocks)
        and len(measured) == 2 * len(valid_pairs)
    )
    obs_counterbalanced = (
        obs_order_valid
        and all_observed_paired
        and obs_ab > 0
        and obs_ba > 0
        and abs(obs_ab - obs_ba) <= 1
        and (obs_ab + obs_ba) == len(valid_pairs)
    )

    if require_full_pairs:
        stat_ok = len(valid_pairs) >= 6 and plan_counterbalanced and obs_counterbalanced
        if len(valid_pairs) < 6:
            reasons.append(f"statistical_rigor: valid pairs {len(valid_pairs)} < 6")
        if not plan_all_paired or not all_observed_paired:
            reasons.append(
                f"statistical_rigor: unbalanced or unpaired trial slots "
                f"(plan_blocks={len(plan_blocks)}, paired_blocks={plan_ab + plan_ba}, "
                f"valid_pairs={len(valid_pairs)}, pairs_seen={len(pairs_map)}, measured={len(measured)})"
            )
        if not plan_counterbalanced:
            reasons.append(
                f"statistical_rigor: plan order not counterbalanced AB/BA (AB={plan_ab}, BA={plan_ba})"
            )
        if not obs_counterbalanced:
            reasons.append(
                f"statistical_rigor: observed execution order not counterbalanced AB/BA matching plan "
                f"(observed AB={obs_ab}, BA={obs_ba}, order_matches_plan={observed_seq == planned_seq})"
            )
        for metric, _, _ in SUMMARY_METRICS:
            metric_pairs = 0
            for _, pair in valid_pairs:
                jv = (pair["js"].get("metrics") or {}).get(metric)
                rv = (pair["rust"].get("metrics") or {}).get(metric)
                if _is_finite_number(jv) and _is_finite_number(rv) and float(jv) > 0 and float(rv) > 0:
                    metric_pairs += 1
            if metric_pairs < 6 or metric_pairs < len(valid_pairs):
                stat_ok = False
                reasons.append(
                    f"statistical_rigor: metric {metric} has only {metric_pairs} complete positive pairs "
                    f"(require >= 6 and all {len(valid_pairs)} valid pairs)"
                )
    else:
        stat_ok = len(measured) >= 1 and all(t.get("ok") for t in measured) and observed_seq == planned_seq
        for t in measured:
            if not t.get("ok"):
                continue
            metrics = t.get("metrics") or {}
            for metric, _, _ in SUMMARY_METRICS:
                val = metrics.get(metric)
                if not _is_finite_number(val) or (metric != "cpu_s_per_gib" and float(val) <= 0) or float(val) < 0:
                    stat_ok = False
                    reasons.append(
                        f"statistical_rigor: trial {t.get('trial_id')} missing valid metric {metric}={val!r}"
                    )

    # 6. end_to_end_relevance (real P2P rx bytes > 0 and HTTP 206)
    e2e_ok = len(measured) > 0
    for t in measured:
        proof = t.get("proof") or {}
        if proof.get("http_status") != 206 or (proof.get("peer_rx_delta_bytes") or 0) <= 0:
            e2e_ok = False
            reasons.append(
                f"end_to_end_relevance: trial {t.get('trial_id')} missing real HTTP 206 or peer_rx_delta_bytes > 0"
            )

    # 7. work_executed_proof
    primary_fixture = _primary_fixture(record)
    proof_ok = len(measured) > 0 and primary_fixture is not None
    if primary_fixture is None:
        reasons.append("work_executed_proof: missing authoritative fixture record")
    for t in measured:
        p_errs = check_trial_proof(
            t,
            expected_verifier_sha256=expected_verifier_sha256,
            fixture=primary_fixture,
        )
        if p_errs:
            proof_ok = False
            reasons.extend(p_errs)

    gates = {
        "limiter_telemetry": lim_ok,
        "fair_parity": fair_ok,
        "caps_and_throttling": caps_ok,
        "zero_silent_errors": zero_err_ok,
        "statistical_rigor": stat_ok,
        "end_to_end_relevance": e2e_ok,
        "work_executed_proof": proof_ok,
    }
    return gates, reasons


def compute_summary(
    record: dict[str, Any],
    *,
    bootstrap_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    require_full_pairs: bool = True,
    expected_verifier_sha256: str | None = None,
) -> list[dict[str, Any]]:
    """Compute the full `summary[]` list from raw `trials[]`."""
    plan = record.get("plan") or {}
    seed = int(plan.get("seed", 1337))
    cases = list(plan.get("cases") or [])
    trials = record.get("trials") or []
    summary_rows: list[dict[str, Any]] = []

    for case in cases:
        measured = [t for t in trials if not t.get("warmup") and t.get("case") == case]
        valid = [t for t in measured if t.get("ok") and not t.get("excluded")]
        gates, _ = evaluate_benchmark_vet(
            record,
            case=case,
            require_full_pairs=require_full_pairs,
            expected_verifier_sha256=expected_verifier_sha256,
        )

        pairs_total = len({t["pair_index"] for t in measured})
        by_pair: dict[int, dict[str, dict[str, Any]]] = {}
        for t in valid:
            by_pair.setdefault(int(t["pair_index"]), {})[t["arm"]] = t
        valid_pair_indices = sorted(
            idx for idx, arms in by_pair.items() if "js" in arms and "rust" in arms
        )

        for metric, unit, direction in SUMMARY_METRICS:
            js_all = [
                t["metrics"][metric]
                for t in valid
                if t["arm"] == "js" and _is_finite_number((t.get("metrics") or {}).get(metric))
            ]
            rust_all = [
                t["metrics"][metric]
                for t in valid
                if t["arm"] == "rust" and _is_finite_number((t.get("metrics") or {}).get(metric))
            ]
            js_stats = summarize_samples(js_all)
            rust_stats = summarize_samples(rust_all)

            paired_comp: dict[str, Any] | None = None
            js_paired: list[float] = []
            rust_paired: list[float] = []
            for idx in valid_pair_indices:
                jv = (by_pair[idx]["js"].get("metrics") or {}).get(metric)
                rv = (by_pair[idx]["rust"].get("metrics") or {}).get(metric)
                if _is_finite_number(jv) and _is_finite_number(rv) and float(jv) > 0 and float(rv) > 0:
                    js_paired.append(float(jv))
                    rust_paired.append(float(rv))
            if js_paired and rust_paired:
                paired_comp = {
                    "bootstrap_log_ratio_ci95": paired_log_ratio_bootstrap_ci(
                        js_paired,
                        rust_paired,
                        n_resamples=bootstrap_resamples,
                        alpha=0.05,
                        seed=seed,
                    ),
                    "wilcoxon": wilcoxon_signed_rank(js_paired, rust_paired),
                    "cliffs_delta": cliffs_delta(js_paired, rust_paired),
                }

            summary_rows.append(
                {
                    "case": case,
                    "metric": metric,
                    "unit": unit,
                    "direction": direction,
                    "pairs_total": pairs_total,
                    "pairs_valid": len(js_paired),
                    "js_stats": js_stats,
                    "rust_stats": rust_stats,
                    "paired_comparison": paired_comp,
                    "benchmark_vet": dict(gates),
                }
            )
    return summary_rows


def _approx_equal(a: Any, b: Any, tol: float = 1e-4, path: str = "") -> list[str]:
    """Deeply compare computed vs stored summary structures with float tolerance."""
    if isinstance(a, bool) or isinstance(b, bool):
        return [] if a is b else [f"{path}: {a!r} != {b!r}"]
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if math.isclose(float(a), float(b), rel_tol=tol, abs_tol=tol):
            return []
        return [f"{path}: stored {a} != recomputed {b}"]
    if type(a) is not type(b):
        return [f"{path}: type {type(a).__name__} != {type(b).__name__}"]
    if isinstance(a, dict):
        errs: list[str] = []
        all_keys = set(a.keys()) | set(b.keys())
        for k in sorted(all_keys):
            if k not in a or k not in b:
                errs.append(f"{path}.{k}: missing key")
            else:
                errs.extend(_approx_equal(a[k], b[k], tol=tol, path=f"{path}.{k}"))
        return errs
    if isinstance(a, list):
        if len(a) != len(b):
            return [f"{path}: list length {len(a)} != {len(b)}"]
        errs = []
        for idx, (av, bv) in enumerate(zip(a, b)):
            errs.extend(_approx_equal(av, bv, tol=tol, path=f"{path}[{idx}]"))
        return errs
    return [] if a == b else [f"{path}: stored {a!r} != recomputed {b!r}"]


def verify_bench_record(
    record: dict[str, Any],
    *,
    allow_smoke: bool = False,
    check_current_verifier_sha: bool = True,
    bootstrap_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
) -> dict[str, Any]:
    """Full independent audit of a `BENCH.v1.json` document."""
    if isinstance(record, dict) and record.get("kind") == "playback":
        from bench.lib.playback_eval import verify_playback_record

        return verify_playback_record(record)
    errors = validate_record_structure(record)
    if errors:
        return {"ok": False, "errors": errors, "gates": {}}

    is_smoke = allow_smoke and record.get("profile") == "nuc-smoke"
    require_full_pairs = not is_smoke
    expected_vsha = verifier_source_sha256() if check_current_verifier_sha else None

    # Audit every non-warmup trial proof & differential parity, plus outcome and warmup integrity.
    if record.get("outcome") != "passed":
        errors.append(f"record outcome is {record.get('outcome')!r}, expected 'passed'")

    primary_fixture = _primary_fixture(record)
    cases = list((record.get("plan") or {}).get("cases") or [])
    trials = record.get("trials") or []
    measured = [t for t in trials if not t.get("warmup")]
    warmups = [t for t in trials if t.get("warmup")]
    if not measured:
        errors.append("no measured (non-warmup) trials present")
    for wt in warmups:
        if cases and wt.get("case") not in cases:
            errors.append(
                f"warmup trial {wt.get('trial_id')}: case {wt.get('case')!r} not declared in plan.cases"
            )
        if not wt.get("ok") or wt.get("errors"):
            errors.append(
                f"warmup trial {wt.get('trial_id')}: failed (ok={wt.get('ok')}, errors={wt.get('errors')})"
            )
    for t in measured:
        if cases and t.get("case") not in cases:
            errors.append(
                f"trial {t.get('trial_id')}: case {t.get('case')!r} not declared in plan.cases"
            )
        errors.extend(
            check_trial_proof(
                t,
                expected_verifier_sha256=expected_vsha,
                fixture=primary_fixture,
            )
        )
    errors.extend(check_differential_parity(trials))

    # Recompute summary and verify against stored summary.
    recomputed = compute_summary(
        record,
        bootstrap_resamples=bootstrap_resamples,
        require_full_pairs=require_full_pairs,
        expected_verifier_sha256=expected_vsha,
    )
    stored = record.get("summary") or []
    errors.extend(_approx_equal(stored, recomputed, tol=1e-3, path="summary"))

    # Aggregate 7 benchmark-vet gates across cases (never pass on an empty case list).
    if not cases:
        all_gates: dict[str, bool] = {g: False for g in BENCHMARK_VET_GATES}
        errors.append("plan.cases must be non-empty")
    else:
        all_gates = {g: True for g in BENCHMARK_VET_GATES}
        for case in cases:
            gates, gate_reasons = evaluate_benchmark_vet(
                record,
                case=case,
                require_full_pairs=require_full_pairs,
                expected_verifier_sha256=expected_vsha,
            )
            for g, val in gates.items():
                all_gates[g] = all_gates[g] and val
            errors.extend(gate_reasons)

    # Deduplicate while preserving order.
    dedup_errors = list(dict.fromkeys(errors))
    ok = len(dedup_errors) == 0 and all(all_gates.values())
    return {
        "ok": ok,
        "profile": record.get("profile"),
        "strict_full_mode": require_full_pairs,
        "gates": all_gates,
        "errors": dedup_errors,
    }
