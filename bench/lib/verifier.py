#!/usr/bin/env python3
"""External out-of-process HTTP Range verifier and negative-control runner.

Runs in its own OS process so HTTP response parsing, SHA-256 verification,
and chunk timing never pollute the engine's CPU or memory telemetry.

Verifies:
- HTTP status == 206 Partial Content
- Exact `Content-Range: bytes <start>-<end>/<total_size>`
- Exact byte length (`actual_bytes == expected_bytes`)
- Exact SHA-256 (`actual_sha256 == expected_sha256`)
- First-byte latency (`ttfb_ms`), end-to-end goodput, and steady-state middle-80% goodput
- Open-loop chunk inter-arrival latency percentiles (`p50`, `p95`, `p99`, `p99_9`)
- Canonicalized status/range/headers for differential parity comparison
- Mandatory negative controls: wrong expected hash (must reject) and offline seeder (must reject)
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import sys
import time
import urllib.parse
from pathlib import Path
from typing import Any

_REPO_ROOT = str(Path(__file__).resolve().parents[2])
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

from bench.lib.stats import summarize_samples

CANONICAL_HEADER_KEYS = (
    "accept-ranges",
    "content-length",
    "content-range",
    "content-type",
)

_FAILURE_CODE_PRIORITY = (
    "network_error",
    "http_error",
    "http_status_mismatch",
    "content_range_mismatch",
    "byte_count_mismatch",
    "sha256_mismatch",
)


def _select_failure_code(error_codes: list[str]) -> str | None:
    for code in _FAILURE_CODE_PRIORITY:
        if code in error_codes:
            return code
    return error_codes[0] if error_codes else None


def verifier_source_sha256() -> str:
    """Return SHA-256 of this verifier script for `proof.verifier_sha256`."""
    return hashlib.sha256(Path(__file__).read_bytes()).hexdigest()


def flip_first_hex_nibble(hex_digest: str) -> str:
    """Return a deliberately corrupted SHA-256 hex string for negative control."""
    if not hex_digest:
        return "0" * 64
    first = hex_digest[0].lower()
    replacement = "f" if first != "f" else "0"
    return replacement + hex_digest[1:]


def canonicalize_headers(raw_headers: list[tuple[str, str]] | dict[str, str]) -> dict[str, str]:
    """Normalize HTTP response headers to a deterministic parity subset."""
    items = raw_headers.items() if isinstance(raw_headers, dict) else raw_headers
    lowered = {k.strip().lower(): v.strip() for k, v in items}
    return {k: lowered[k] for k in CANONICAL_HEADER_KEYS if k in lowered}


def expected_content_range_header(start: int, length: int, total_size: int) -> str:
    end = start + length - 1
    return f"bytes {start}-{end}/{total_size}"


def verify_http_range(
    url: str,
    *,
    start: int,
    expected_bytes: int,
    total_size: int,
    expected_sha256: str,
    timeout_s: float = 120.0,
    chunk_size: int = 262_144,
    rate_bytes_per_s: float | None = None,
) -> dict[str, Any]:
    """Execute one HTTP Range GET and return full proof, metrics, and parity snapshot."""
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"unsupported URL scheme: {parsed.scheme}")
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    target_path = parsed.path or "/"
    if parsed.query:
        target_path = f"{target_path}?{parsed.query}"

    end = start + expected_bytes - 1
    exp_range = expected_content_range_header(start, expected_bytes, total_size)
    verifier_hash = verifier_source_sha256()

    conn_cls = (
        http.client.HTTPSConnection
        if parsed.scheme == "https"
        else http.client.HTTPConnection
    )
    conn = conn_cls(host, port, timeout=timeout_s)

    t_send = time.perf_counter_ns()
    t_first_byte: int | None = None
    t_10: int | None = None
    t_90: int | None = None
    bytes_10 = 0
    bytes_90 = 0
    threshold_10 = int(expected_bytes * 0.10)
    threshold_90 = int(expected_bytes * 0.90)

    chunk_latencies_ms: list[float] = []
    hasher = hashlib.sha256()
    actual_bytes = 0
    status_code: int | None = None
    content_range: str | None = None
    canonical_headers: dict[str, str] = {}
    errors: list[str] = []
    error_codes: list[str] = []

    def _add_error(code: str, message: str) -> None:
        if code not in error_codes:
            error_codes.append(code)
        errors.append(message)

    try:
        conn.request(
            "GET",
            target_path,
            headers={
                "Range": f"bytes={start}-{end}",
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        status_code = int(resp.status)
        raw_headers = resp.getheaders()
        canonical_headers = canonicalize_headers(raw_headers)
        content_range = canonical_headers.get("content-range")

        if status_code != 206:
            _add_error(
                "http_status_mismatch",
                f"http_status_mismatch: expected 206, got {status_code}",
            )
        if content_range != exp_range:
            _add_error(
                "content_range_mismatch",
                f"content_range_mismatch: expected '{exp_range}', got '{content_range}'",
            )

        prev_ts = t_send
        # Read a single byte first so TTFB reflects true first-byte arrival rather than waiting for 256 KiB.
        first_byte = resp.read(1)
        if first_byte:
            first_ts = time.perf_counter_ns()
            t_first_byte = first_ts
            chunk_latencies_ms.append((first_ts - prev_ts) / 1e6)
            prev_ts = first_ts

            hasher.update(first_byte)
            actual_bytes += len(first_byte)
            if t_10 is None and actual_bytes >= threshold_10:
                t_10 = first_ts
                bytes_10 = actual_bytes
            if t_90 is None and actual_bytes >= threshold_90:
                t_90 = first_ts
                bytes_90 = actual_bytes

            while True:
                chunk = resp.read(chunk_size)
                now_ts = time.perf_counter_ns()
                if not chunk:
                    break
                chunk_latencies_ms.append((now_ts - prev_ts) / 1e6)
                prev_ts = now_ts

                hasher.update(chunk)
                actual_bytes += len(chunk)

                if t_10 is None and actual_bytes >= threshold_10:
                    t_10 = now_ts
                    bytes_10 = actual_bytes
                if t_90 is None and actual_bytes >= threshold_90:
                    t_90 = now_ts
                    bytes_90 = actual_bytes

                if rate_bytes_per_s and rate_bytes_per_s > 0:
                    elapsed_s_now = (now_ts - t_send) / 1e9
                    target_s = actual_bytes / rate_bytes_per_s
                    if target_s > elapsed_s_now:
                        time.sleep(min(target_s - elapsed_s_now, timeout_s))

        t_end = time.perf_counter_ns()
    except OSError as exc:
        t_end = time.perf_counter_ns()
        _add_error("network_error", f"network_error: {exc}")
    except http.client.HTTPException as exc:
        t_end = time.perf_counter_ns()
        _add_error("http_error", f"http_error: {exc}")
    finally:
        conn.close()

    actual_sha256 = hasher.hexdigest() if actual_bytes > 0 else None
    if actual_bytes != expected_bytes:
        _add_error(
            "byte_count_mismatch",
            f"byte_count_mismatch: expected {expected_bytes}, got {actual_bytes}",
        )
    has_transport_error = "network_error" in error_codes or "http_error" in error_codes
    if (
        expected_sha256
        and not has_transport_error
        and status_code == 206
        and actual_bytes == expected_bytes
        and actual_sha256 is not None
        and actual_sha256 != expected_sha256.lower()
    ):
        _add_error(
            "sha256_mismatch",
            f"sha256_mismatch: expected {expected_sha256.lower()}, got {actual_sha256}",
        )

    elapsed_s = max((t_end - t_send) / 1e9, 1e-9)
    ttfb_ms = ((t_first_byte - t_send) / 1e6) if t_first_byte is not None else None
    goodput_mbps = (actual_bytes / elapsed_s / 1e6) if actual_bytes > 0 else 0.0

    mid80_mbps: float | None = None
    if t_10 is not None and t_90 is not None and t_90 > t_10 and bytes_90 > bytes_10:
        mid80_mbps = round((bytes_90 - bytes_10) / ((t_90 - t_10) / 1e9) / 1e6, 6)
    elif actual_bytes > 0:
        mid80_mbps = round(goodput_mbps, 6)

    ok = len(errors) == 0
    failure_code = _select_failure_code(error_codes)
    return {
        "ok": ok,
        "failure_code": failure_code,
        "error_codes": error_codes,
        "errors": errors,
        "proof": {
            "verifier_sha256": verifier_hash,
            "http_status": status_code,
            "content_range": content_range,
            "expected_content_range": exp_range,
            "expected_bytes": expected_bytes,
            "actual_bytes": actual_bytes,
            "expected_sha256": expected_sha256.lower(),
            "actual_sha256": actual_sha256,
        },
        "metrics": {
            "ttfb_ms": round(ttfb_ms, 6) if ttfb_ms is not None else None,
            "elapsed_s": round(elapsed_s, 6),
            "goodput_mbps": round(goodput_mbps, 6),
            "mid80_goodput_mbps": mid80_mbps,
            "bytes": actual_bytes,
            "chunk_latency_ms": summarize_samples(chunk_latencies_ms),
        },
        "parity": {
            "canonical_status": status_code,
            "canonical_range": content_range,
            "canonical_headers": canonical_headers,
        },
    }


def run_wrong_hash_negative_control(
    url: str,
    *,
    start: int,
    expected_bytes: int,
    total_size: int,
    true_sha256: str,
    timeout_s: float = 60.0,
) -> dict[str, Any]:
    """Negative control: require HTTP 206 with exact range bytes rejected specifically for SHA-256 mismatch."""
    expected_true = true_sha256.lower()
    bad_hash = flip_first_hex_nibble(expected_true)
    res = verify_http_range(
        url,
        start=start,
        expected_bytes=expected_bytes,
        total_size=total_size,
        expected_sha256=bad_hash,
        timeout_s=timeout_s,
    )
    proof = res["proof"]
    error_codes = list(res.get("error_codes") or [])
    only_hash_mismatch = (
        (not res["ok"])
        and res["failure_code"] == "sha256_mismatch"
        and error_codes == ["sha256_mismatch"]
        and proof["http_status"] == 206
        and proof["content_range"] == proof["expected_content_range"]
        and proof["actual_bytes"] == expected_bytes
    )
    actual_matches_true = proof["actual_sha256"] == expected_true
    rejected = only_hash_mismatch and actual_matches_true

    if rejected:
        failure_code = "sha256_mismatch"
    elif res["ok"]:
        failure_code = "wrong_hash_accepted"
    elif res["failure_code"] != "sha256_mismatch":
        failure_code = res["failure_code"] or "unknown_error"
    elif not actual_matches_true:
        failure_code = "actual_sha256_unexpected"
    else:
        failure_code = "unexpected_rejection_reason"

    return {
        "control": "wrong_hash",
        "rejected": rejected,
        "failure_code": failure_code,
        "error_codes": error_codes,
        "errors": res["errors"],
        "http_status": proof["http_status"],
        "content_range": proof["content_range"],
        "expected_bytes": expected_bytes,
        "actual_bytes": proof["actual_bytes"],
        "true_sha256": expected_true,
        "actual_sha256": proof["actual_sha256"],
        "bad_expected_sha256": bad_hash,
    }


def run_seeder_offline_negative_control(
    url: str,
    *,
    start: int,
    expected_bytes: int,
    total_size: int,
    expected_sha256: str,
    timeout_s: float = 5.0,
) -> dict[str, Any]:
    """Negative control: verify that fetching with seeder offline fails via transport/HTTP/incomplete transfer."""
    res = verify_http_range(
        url,
        start=start,
        expected_bytes=expected_bytes,
        total_size=total_size,
        expected_sha256=expected_sha256,
        timeout_s=timeout_s,
    )
    proof = res["proof"]
    error_codes = list(res.get("error_codes") or [])
    has_offline_error = any(
        code in error_codes
        for code in ("network_error", "http_error", "http_status_mismatch", "byte_count_mismatch")
    )
    full_206_received = (
        proof["http_status"] == 206
        and proof["actual_bytes"] == expected_bytes
    )
    rejected = (
        (not res["ok"])
        and has_offline_error
        and (not full_206_received)
        and res["failure_code"] != "sha256_mismatch"
    )
    if rejected:
        failure_code = res["failure_code"]
    elif res["ok"]:
        failure_code = "offline_unexpected_success"
    elif res["failure_code"] == "sha256_mismatch":
        failure_code = "offline_served_full_range_hash_mismatch"
    else:
        failure_code = res["failure_code"] or "unknown_error"
    return {
        "control": "seeder_offline",
        "rejected": rejected,
        "failure_code": failure_code,
        "error_codes": error_codes,
        "errors": res["errors"],
        "http_status": proof["http_status"],
        "actual_bytes": proof["actual_bytes"],
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="External HTTP Range verifier for PearTube benchmarks."
    )
    parser.add_argument("--url", required=True)
    parser.add_argument("--start", type=int, default=0)
    parser.add_argument("--bytes", type=int, required=True, dest="expected_bytes")
    parser.add_argument("--total-size", type=int, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--timeout", type=float, default=120.0)
    parser.add_argument("--rate", type=float, default=None)
    parser.add_argument(
        "--mode",
        choices=("positive", "wrong-hash", "seeder-offline"),
        default="positive",
    )
    args = parser.parse_args()

    if args.mode == "wrong-hash":
        out = run_wrong_hash_negative_control(
            args.url,
            start=args.start,
            expected_bytes=args.expected_bytes,
            total_size=args.total_size,
            true_sha256=args.sha256,
            timeout_s=args.timeout,
        )
        print(json.dumps(out))
        return 0 if out["rejected"] else 1

    if args.mode == "seeder-offline":
        out = run_seeder_offline_negative_control(
            args.url,
            start=args.start,
            expected_bytes=args.expected_bytes,
            total_size=args.total_size,
            expected_sha256=args.sha256,
            timeout_s=args.timeout,
        )
        print(json.dumps(out))
        return 0 if out["rejected"] else 1

    out = verify_http_range(
        args.url,
        start=args.start,
        expected_bytes=args.expected_bytes,
        total_size=args.total_size,
        expected_sha256=args.sha256,
        timeout_s=args.timeout,
        rate_bytes_per_s=args.rate,
    )
    print(json.dumps(out))
    return 0 if out["ok"] else 1


if __name__ == "__main__":
    # Allow running directly as `python3 bench/lib/verifier.py` or `-m bench.lib.verifier`.
    sys.exit(main())
