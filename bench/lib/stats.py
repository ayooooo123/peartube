"""Pure-stdlib statistics, counterbalanced AB/BA planning, and Otava export.

Provides:
- Seeded randomized counterbalanced AB/BA paired trial order generator + plan SHA-256
- Percentile / open-loop HDR-style latency & throughput summaries (p50/p95/p99/p99.9)
- 10,000-resample BCa paired bootstrap 95% CI on median log-ratio ln(Rust / JS)
- Exact (n <= 20) and asymptotic (n > 20) Wilcoxon signed-rank test
- Cliff's delta non-parametric effect size with Romano magnitude thresholds
- Apache-Otava-compatible `runs.jsonl` record builder
"""

from __future__ import annotations

import hashlib
import json
import math
import random
import statistics
from typing import Any, Iterable, Sequence

DEFAULT_BOOTSTRAP_RESAMPLES = 10_000


def canonical_json(obj: Any) -> str:
    """Deterministic compact JSON encoding for hashing and plan fingerprints."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def plan_sha256(plan_without_hash: dict[str, Any]) -> str:
    """Compute SHA-256 of a plan dictionary excluding its `sha256` field."""
    clean = {k: v for k, v in plan_without_hash.items() if k != "sha256"}
    return hashlib.sha256(canonical_json(clean).encode("utf-8")).hexdigest()


def generate_abba_plan(
    pairs: int,
    seed: int,
    arms: tuple[str, ...] = ("js", "rust"),
) -> list[dict[str, Any]]:
    """Generate a seeded, counterbalanced randomized AB/BA paired block order.

    For two arms, half the pairs run `[arm0, arm1]` and half run `[arm1, arm0]`
    (when `pairs` is odd, the extra pair flips deterministically using `seed`),
    then the pair blocks are shuffled with `random.Random(seed)`.
    For a single arm (e.g. single-arm smoke), every pair contains `[arms[0]]`.
    """
    if pairs < 1:
        raise ValueError("pairs must be >= 1")
    if not arms:
        raise ValueError("arms must not be empty")
    rng = random.Random(seed)
    if len(arms) == 1:
        return [{"pair_index": idx, "arms": [arms[0]]} for idx in range(pairs)]
    if len(arms) != 2:
        raise ValueError("AB/BA generator supports 1 or 2 arms")

    a, b = arms
    half = pairs // 2
    blocks: list[list[str]] = [[a, b]] * half + [[b, a]] * half
    if pairs % 2 == 1:
        blocks.append([a, b] if rng.random() < 0.5 else [b, a])
    rng.shuffle(blocks)
    return [{"pair_index": idx, "arms": list(order)} for idx, order in enumerate(blocks)]


def percentile(sorted_values: Sequence[float], q: float) -> float:
    """Linear-interpolated percentile (R-7 / NumPy default) for q in [0, 100]."""
    if not sorted_values:
        raise ValueError("cannot compute percentile of empty sequence")
    if len(sorted_values) == 1:
        return float(sorted_values[0])
    pos = (q / 100.0) * (len(sorted_values) - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return float(sorted_values[lo])
    frac = pos - lo
    return float(sorted_values[lo] + frac * (sorted_values[hi] - sorted_values[lo]))


def summarize_samples(values: Iterable[float]) -> dict[str, Any] | None:
    """Compute n, min, max, mean, median, IQR, and p50/p95/p99/p99.9."""
    clean = sorted(float(v) for v in values if v is not None and math.isfinite(float(v)))
    if not clean:
        return None
    p25 = percentile(clean, 25.0)
    p50 = percentile(clean, 50.0)
    p75 = percentile(clean, 75.0)
    return {
        "n": len(clean),
        "min": round(clean[0], 6),
        "max": round(clean[-1], 6),
        "mean": round(statistics.fmean(clean), 6),
        "median": round(p50, 6),
        "iqr": round(p75 - p25, 6),
        "p50": round(p50, 6),
        "p95": round(percentile(clean, 95.0), 6),
        "p99": round(percentile(clean, 99.0), 6),
        "p99_9": round(percentile(clean, 99.9), 6),
    }


def _norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(z / math.sqrt(2.0)))


def _norm_ppf(p: float) -> float:
    """Acklam's rational approximation to the standard normal inverse CDF."""
    if p <= 0.0:
        return -math.inf
    if p >= 1.0:
        return math.inf
    a = (
        -3.969683028665376e01,
        2.209460984245205e02,
        -2.759285104469687e02,
        1.383577518672690e02,
        -3.066479806614716e01,
        2.506628277459239e00,
    )
    b = (
        -5.447609879822406e01,
        1.615858368580409e02,
        -1.556989798598866e02,
        6.680131188771972e01,
        -1.328068155288572e01,
    )
    c = (
        -7.784894002430293e-03,
        -3.223964580411365e-01,
        -2.400758277161838e00,
        -2.549732539343734e00,
        4.374664141464968e00,
        2.938163982698783e00,
    )
    d = (
        7.784695709041462e-03,
        3.224671290700398e-01,
        2.445134137142996e00,
        3.754408661907416e00,
    )
    plow = 0.02425
    phigh = 1.0 - plow
    if p < plow:
        q = math.sqrt(-2.0 * math.log(p))
        return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
            (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
        )
    if p <= phigh:
        q = p - 0.5
        r = q * q
        return (
            (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q
            / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1.0)
        )
    q = math.sqrt(-2.0 * math.log(1.0 - p))
    return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / (
        (((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1.0
    )


def paired_log_ratio_bootstrap_ci(
    js_values: Sequence[float],
    rust_values: Sequence[float],
    *,
    n_resamples: int = DEFAULT_BOOTSTRAP_RESAMPLES,
    alpha: float = 0.05,
    seed: int = 1337,
) -> dict[str, Any]:
    """BCa paired bootstrap 95% CI on median log-ratio ln(Rust_i / JS_i).

    Requires paired strictly positive values for both arms.
    """
    if len(js_values) != len(rust_values):
        raise ValueError("paired inputs must have equal length")
    pairs = [
        (float(j), float(r))
        for j, r in zip(js_values, rust_values)
        if j is not None and r is not None and float(j) > 0.0 and float(r) > 0.0
    ]
    n = len(pairs)
    if n == 0:
        raise ValueError("no valid positive pairs for log-ratio bootstrap")
    log_ratios = [math.log(r / j) for j, r in pairs]
    theta_hat = statistics.median(log_ratios)

    if n == 1:
        ratio = math.exp(theta_hat)
        return {
            "method": "bca",
            "n_pairs": 1,
            "resamples": n_resamples,
            "alpha": alpha,
            "median_log_ratio": round(theta_hat, 6),
            "ci_log_low": round(theta_hat, 6),
            "ci_log_high": round(theta_hat, 6),
            "median_ratio": round(ratio, 6),
            "ci_ratio_low": round(ratio, 6),
            "ci_ratio_high": round(ratio, 6),
        }

    rng = random.Random(seed)
    boot = sorted(
        statistics.median(log_ratios[rng.randrange(n)] for _ in range(n))
        for _ in range(n_resamples)
    )

    # Bias-correction z0 from proportion of bootstrap replicates strictly below theta_hat
    # (half-count ties to keep symmetric distributions unbiased).
    less = sum(1 for val in boot if val < theta_hat)
    equal = sum(1 for val in boot if val == theta_hat)
    prop = (less + 0.5 * equal) / n_resamples
    eps = 0.5 / n_resamples
    prop = min(max(prop, eps), 1.0 - eps)
    z0 = _norm_ppf(prop)

    # Jackknife acceleration `a`.
    jack = [
        statistics.median(log_ratios[:i] + log_ratios[i + 1 :])
        for i in range(n)
    ]
    jack_mean = statistics.fmean(jack)
    diffs = [jack_mean - val for val in jack]
    denom = sum(d * d for d in diffs)
    if denom > 0.0:
        accel = sum(d * d * d for d in diffs) / (6.0 * (denom ** 1.5))
    else:
        accel = 0.0

    def _adj_alpha(z_a: float) -> float:
        num = z0 + z_a
        den = 1.0 - accel * num
        if abs(den) < 1e-12:
            return _norm_cdf(z_a)
        return min(max(_norm_cdf(z0 + num / den), 0.0), 1.0)

    z_lo = _norm_ppf(alpha / 2.0)
    z_hi = _norm_ppf(1.0 - alpha / 2.0)
    a_lo = _adj_alpha(z_lo)
    a_hi = _adj_alpha(z_hi)

    ci_log_low = percentile(boot, a_lo * 100.0)
    ci_log_high = percentile(boot, a_hi * 100.0)
    if ci_log_low > ci_log_high:
        ci_log_low, ci_log_high = ci_log_high, ci_log_low

    return {
        "method": "bca",
        "n_pairs": n,
        "resamples": n_resamples,
        "alpha": alpha,
        "median_log_ratio": round(theta_hat, 6),
        "ci_log_low": round(ci_log_low, 6),
        "ci_log_high": round(ci_log_high, 6),
        "median_ratio": round(math.exp(theta_hat), 6),
        "ci_ratio_low": round(math.exp(ci_log_low), 6),
        "ci_ratio_high": round(math.exp(ci_log_high), 6),
    }


def _average_ranks(abs_diffs: Sequence[float]) -> tuple[list[float], list[int]]:
    """Assign average ranks (1-based) to positive values and return tie group sizes."""
    indexed = sorted(enumerate(abs_diffs), key=lambda item: item[1])
    ranks = [0.0] * len(abs_diffs)
    tie_sizes: list[int] = []
    i = 0
    while i < len(indexed):
        j = i + 1
        while j < len(indexed) and indexed[j][1] == indexed[i][1]:
            j += 1
        avg_rank = 0.5 * ((i + 1) + j)
        for k in range(i, j):
            ranks[indexed[k][0]] = avg_rank
        if j - i > 1:
            tie_sizes.append(j - i)
        i = j
    return ranks, tie_sizes


def wilcoxon_signed_rank(x: Sequence[float], y: Sequence[float]) -> dict[str, Any]:
    """Two-sided Wilcoxon signed-rank test on paired samples (y_i - x_i).

    Uses exact enumeration over all 2^n sign assignments when n_nonzero <= 20,
    and normal approximation with tie and continuity correction for n > 20.
    """
    if len(x) != len(y):
        raise ValueError("paired inputs must have equal length")
    diffs = [float(b) - float(a) for a, b in zip(x, y) if float(b) != float(a)]
    n = len(diffs)
    if n == 0:
        return {
            "statistic": 0.0,
            "w_plus": 0.0,
            "w_minus": 0.0,
            "p_value": 1.0,
            "n_nonzero": 0,
            "method": "degenerate",
        }
    abs_diffs = [abs(d) for d in diffs]
    ranks, tie_sizes = _average_ranks(abs_diffs)
    w_plus = sum(r for r, d in zip(ranks, diffs) if d > 0)
    w_minus = sum(r for r, d in zip(ranks, diffs) if d < 0)
    stat = min(w_plus, w_minus)

    if n <= 20:
        # Exact two-sided p-value by enumerating sums of subsets of `ranks`.
        # Scale by 2 so half-ranks become exact integers.
        int_ranks = [int(round(r * 2)) for r in ranks]
        total = sum(int_ranks)
        obs = int(round(stat * 2))
        counts: dict[int, int] = {0: 1}
        for r in int_ranks:
            next_counts = dict(counts)
            for s, c in counts.items():
                next_counts[s + r] = next_counts.get(s + r, 0) + c
            counts = next_counts
        extreme = sum(c for s, c in counts.items() if min(s, total - s) <= obs)
        p_val = min(1.0, extreme / float(1 << n))
        method = "exact"
    else:
        mean_w = n * (n + 1) / 4.0
        tie_corr = sum(t * t * t - t for t in tie_sizes) / 48.0
        var_w = n * (n + 1) * (2 * n + 1) / 24.0 - tie_corr
        if var_w <= 0.0:
            p_val = 1.0
        else:
            z = (abs(w_plus - mean_w) - 0.5) / math.sqrt(var_w)
            p_val = min(1.0, max(0.0, 2.0 * (1.0 - _norm_cdf(max(0.0, z)))))
        method = "asymptotic"

    return {
        "statistic": round(stat, 6),
        "w_plus": round(w_plus, 6),
        "w_minus": round(w_minus, 6),
        "p_value": round(p_val, 6),
        "n_nonzero": n,
        "method": method,
    }


def cliffs_delta(x: Sequence[float], y: Sequence[float]) -> dict[str, Any]:
    """Compute Cliff's delta effect size comparing y against x: P(y > x) - P(y < x).

    Positive delta means `y` (Rust) tends to be larger than `x` (JS).
    Uses Romano et al. (2006) magnitude thresholds: <0.147 negligible,
    <0.33 small, <0.474 medium, >=0.474 large.
    """
    xs = [float(v) for v in x]
    ys = [float(v) for v in y]
    if not xs or not ys:
        raise ValueError("cannot compute Cliff's delta on empty sequence")
    gt = 0
    lt = 0
    for yv in ys:
        for xv in xs:
            if yv > xv:
                gt += 1
            elif yv < xv:
                lt += 1
    delta = (gt - lt) / float(len(xs) * len(ys))
    ad = abs(delta)
    if ad < 0.147:
        mag = "negligible"
    elif ad < 0.33:
        mag = "small"
    elif ad < 0.474:
        mag = "medium"
    else:
        mag = "large"
    return {"delta": round(delta, 6), "magnitude": mag}


def to_otava_record(
    trial: dict[str, Any],
    *,
    run_id: str,
    profile: str,
    builds: dict[str, Any],
    timestamp_s: int,
) -> dict[str, Any]:
    """Format one trial as an Apache-Otava-compatible JSONL object.

    Otava's JSONL reader expects `timestamp` (Unix epoch seconds), `attributes`
    (string metadata identifying commit/arm/case), and `metrics` (numeric KPIs).
    """
    arm = trial["arm"]
    build = builds.get(arm, {})
    shas = build.get("shas") or {}
    commit = shas.get("peartube") or shas.get("peartube_native") or "unknown"
    raw_metrics = trial.get("metrics") or {}
    metrics: dict[str, float] = {}
    for key in (
        "goodput_mbps",
        "mid80_goodput_mbps",
        "ttfb_ms",
        "elapsed_s",
        "cpu_s",
        "cpu_s_per_gib",
        "pss_bytes",
        "private_dirty_bytes",
        "rss_bytes",
        "fd_delta",
        "threads_peak",
    ):
        val = raw_metrics.get(key)
        if val is not None and math.isfinite(float(val)):
            metrics[key] = float(val)
    chunk_stats = raw_metrics.get("chunk_latency_ms") or {}
    for pct in ("p50", "p95", "p99", "p99_9"):
        val = chunk_stats.get(pct)
        if val is not None and math.isfinite(float(val)):
            metrics[f"chunk_latency_{pct}_ms"] = float(val)
    return {
        "timestamp": int(timestamp_s),
        "attributes": {
            "run_id": run_id,
            "trial_id": trial["trial_id"],
            "profile": profile,
            "case": trial["case"],
            "arm": arm,
            "commit": str(commit),
            "runtime": str(build.get("runtime") or arm),
            "ok": str(bool(trial.get("ok"))).lower(),
            "excluded": str(bool(trial.get("excluded"))).lower(),
        },
        "metrics": metrics,
    }
