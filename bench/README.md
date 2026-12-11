# PearTube Rust vs Bare/JS Benchmark & Differential Eval Harness

`bench/` is the version-controlled, Python-stdlib-first harness for measuring and comparing the Rust engine (`peartube-native`) against the pinned Bare JavaScript engine on identical P2P/HTTP workloads.

## Core Design Rules

1. **No Node-as-Bare substitution.** JavaScript trials execute through `bench/adapters/bare_receiver.mjs` on the repository's pinned `bare` binary (`node_modules/.bin/bare` or `$PEARTUBE_BARE_BIN`). The adapter exits with status `2` if launched under Node.js.
2. **External out-of-process verification.** `bench/lib/verifier.py` runs in its own OS process, requests `Range: bytes=0-16777215`, verifies HTTP `206 Partial Content`, exact `Content-Range`, exact byte count, and exact SHA-256, and computes TTFB, end-to-end goodput, middle-80% steady-state goodput, and chunk latency percentiles (`p50`, `p95`, `p99`, `p99.9`). The engine process never hashes or parses its own HTTP response.
3. **Engine-only process-tree telemetry.** `bench/lib/telemetry.py` samples `/proc/<pid>/stat`, `/proc/<pid>/smaps_rollup` (`Pss`, `Private_Dirty`, `Rss`), thread counts, and `/proc/<pid>/fd` open-FD leak deltas strictly on the receiver PID tree.
4. **Never drop bad or throttled runs silently.** `bench/lib/hostguard.py` enforces CPU busy/load, CPU governor consistency, thermal pre-flight (`< 75°C`), matched pair start temperatures (within `3°C`), and `package_throttle_count` delta tracking. Failed or throttled trials stay in `BENCH.v1.json` with explicit `ok` / `excluded` / `exclusion_reason` fields.
5. **Mandatory positive and negative controls.** Every run executes:
   - Positive control: full 16 MiB Range transfer with exact `206`, `Content-Range`, byte count, SHA-256, and `peer_rx_delta_bytes > 0`.
   - Negative control (`wrong_hash`): mutated expected SHA-256 must be rejected by the verifier.
   - Negative control (`seeder_offline`): fetching from an uncached receiver with the seeder shut down must fail visibly.

## Directory Layout

- `bench/schema/BENCH.v1.json` — JSON Schema (Draft 2020-12) for benchmark records.
- `bench/run.py` — Unified CLI (`prepare`, `run`, `verify`) emitting `plan.json`, `BENCH.v1.json`, Apache-Otava-compatible `runs.jsonl`, and `telemetry.jsonl`.
- `bench/lib/hostguard.py` — Host quietness, governor, CPU topology/`taskset`, thermal `< 75°C` + `3°C` pair match, and throttle counter deltas.
- `bench/lib/stats.py` — Seeded counterbalanced AB/BA pair planner, percentile aggregator, 10,000-resample BCa paired bootstrap 95% CI on median log-ratio `ln(Rust / JS)`, exact/asymptotic Wilcoxon signed-rank test, Cliff's delta, and Apache Otava JSONL formatter.
- `bench/lib/telemetry.py` — Engine-scoped Linux `/proc` process-tree sampler (with macOS fallback).
- `bench/lib/verifier.py` — Standalone out-of-process HTTP Range verifier and negative-control runner.
- `bench/lib/schema_check.py` — Pure-stdlib `BENCH.v1.json` auditor, summary recomputation check, differential parity check, and 7-gate `benchmark-vet` evaluator.
- `bench/adapters/bare_receiver.mjs` — Pinned Bare adapter (`seed` and `serve` modes).
- `bench/cases/p2p_range_16m.py` — Phase-1 runnable 16 MiB Range streaming case.
- `bench/netlab/` — Phase-2 rootless `netns` + `tc tbf`/`tc netem gemodel` + `nftables` NAT emulation scaffold.
- `bench/test_bench.py` — Unit test suite (`python3 -m unittest discover -s bench`).

## Quick Start (Phase 1)

### 1. Run Unit Tests

```sh
python3 -m unittest discover -s bench -v
```

### 2. Prepare, Run, and Verify a Bench Batch

Single-arm Bare smoke run (`nuc-smoke`):

```sh
python3 bench/run.py prepare --out /tmp/pt-bench-smoke --profile nuc-smoke --arms js --pairs 1 --warmups 0
python3 bench/run.py run     --out /tmp/pt-bench-smoke
python3 bench/run.py verify  /tmp/pt-bench-smoke/BENCH.v1.json --allow-smoke
```

Full paired Rust vs Bare/JS A/B run (`nuc-full`, `>= 6` counterbalanced AB/BA pairs):

```sh
python3 bench/run.py prepare \
  --out /tmp/pt-bench-full \
  --profile nuc-full \
  --arms js,rust \
  --pairs 6 \
  --warmups 1 \
  --rust-serve-bin /path/to/rust_serve_adapter \
  --rust-seed-bin /path/to/seed_ab \
  --cpus 0,2,4,6

python3 bench/run.py run    --out /tmp/pt-bench-full
python3 bench/run.py verify /tmp/pt-bench-full/BENCH.v1.json
```

On the shared Linux benchmark host, wrap execution in exclusive-slot isolation (for example `nuc-slot --alone`) so no concurrent builds or jobs skew CPU, memory, or loopback scheduling.

### 3. Apache Otava Change-Point Integration

Each run writes `runs.jsonl` alongside `BENCH.v1.json` with one JSON record per measured trial (`timestamp`, `attributes`, `metrics`). Feed historical `runs.jsonl` files into Apache Otava's E-divisive change-point detector to catch regressions across commits.

## `benchmark-vet` 7 Gates (Checked by `verify`)

1. `limiter_telemetry` — Pre/post host quietness, CPU busy/load, and throttle counters recorded for every trial.
2. `fair_parity` — JS arm runs on pinned Bare (never Node.js); Rust arm runs release build; full mode requires both arms.
3. `caps_and_throttling` — Zero thermal throttle deltas, start temp `< 75°C`, pair start temp spread `<= 3°C`, consistent CPU governors.
4. `zero_silent_errors` — Every planned trial slot is present, zero failed or silently dropped trials, zero FD leaks, zero silent byte drops.
5. `statistical_rigor` — `>= 6` valid counterbalanced AB/BA pairs in full mode, with median, `p50`/`p95`/`p99`/`p99.9`, 10,000-resample BCa paired bootstrap 95% CI, Wilcoxon signed-rank, and Cliff's delta recomputed identically by `verify`.
6. `end_to_end_relevance` — Real P2P replication (`peer_rx_delta_bytes > 0`) and HTTP `206 Partial Content` on a fresh uncached store.
7. `work_executed_proof` — External verifier SHA-256 match, exact `Content-Range`, exact bytes, exact SHA-256, positive control passed, and both negative controls (`wrong_hash`, `seeder_offline`) rejected.

## Phase-2 Roadmap

### 1. Rootless `netlab` (`bench/netlab/`)

Inspect any Phase-2 network profile with:

```sh
python3 bench/netlab/netlab.py --list
python3 bench/netlab/netlab.py --profile bursty_wireless --dry-run
python3 bench/netlab/netlab.py --profile wifi_cell_handoff --nat symmetric --dry-run
```

Profiles scaffolded in `bench/netlab/profiles.json` using RFC 2544 test subnets (`198.18.0.0/24`), rootless `unshare -Urn`, `veth`, `tc tbf`, `tc netem loss gemodel`, and `nftables` (`full_cone`, `address_restricted`, `symmetric`):
- `clean_wan` — 100/100 Mbps, 30 ms RTT ± 2 ms, 0% loss, Full-Cone NAT.
- `bursty_wireless` — 50/20 Mbps, 44 ms RTT ± 12 ms, Gilbert-Elliott bursty packet loss (`gemodel 2% 25% 98% 0.5%`), Address-Restricted NAT.
- `4g_capped` — 12/4 Mbps `tbf`, 64 ms RTT ± 18 ms, `gemodel`, Symmetric NAT.
- `wifi_cell_handoff` — Mid-transfer transition from `bursty_wireless` to `4g_capped` with conntrack flush / UDP port rebinding.

### 2. Four-Way Differential Matrix

Extend `p2p_range_16m` and Phase-2 seek/cancel/backpressure/hydration scenarios across all four seeder-receiver combinations (`JS@JS`, `JS@Rust`, `Rust@JS`, `Rust@Rust`) with side-by-side canonical HTTP header/range equality, cancel-sequence parity, FD-leak assertions, and zero-silent-drop checks.

### 3. Android Pixel 5a Profiling (`profile: "pixel5a"`)

- Target **only** the dedicated Pixel 5a test device via explicit `adb -s "$PEARTUBE_ANDROID_SERIAL"` after verifying device identity (`ro.product.device == barbet`). Never fall back to or touch a production phone.
- Debug builds only on Pixel 5a.
- Launch cold/warm start measurements exclusively via `adb -s "$PEARTUBE_ANDROID_SERIAL" shell am start -W -n <pkg>/<activity>` — **never** use `adb shell monkey` (it calls `thawRotation()` and mutates Auto-rotate).
- Capture Perfetto traces (`perfetto` system/app ftrace + `atrace` + RSS/GPU/binder) alongside battery/SoC thermal pre-flight gates (`battery < 40°C`, `SoC < 75°C`, matched pair start within `3°C`) and emit records in the same `BENCH.v1.json` + `runs.jsonl` format.
