#!/usr/bin/env python3
"""Host pre-flight gate, thermal guard, topology discovery, and throttle tracking.

Refuses to start timed samples on a busy or overheated host, records CPU
governor consistency, physical core topology, optional `taskset` pinning,
and hardware thermal throttle counters before and after each trial.

Never silently drops throttled or failed runs: callers record every reading
into `BENCH.v1.json` so `verify` can audit all `benchmark-vet` gates.
"""

from __future__ import annotations

import argparse
import ctypes
import glob
import json
import os
import platform
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

EXIT_BUSY = 75  # EX_TEMPFAIL: caller can retry once the host settles

DEFAULT_MAX_BUSY = 0.15
DEFAULT_MAX_LOAD_PER_CORE = 0.50
DEFAULT_MAX_START_TEMP_C = 75.0
DEFAULT_MAX_PAIR_TEMP_DELTA_C = 3.0


class BusyHost(RuntimeError):
    """The host stayed busy or hot for the full wait. No sample may start."""

    def __init__(self, state_dict: dict[str, Any]):
        self.state = state_dict
        reasons = state_dict.get("gate_failures") or []
        detail = "; ".join(reasons) if reasons else (
            f"busy share {state_dict.get('busy')} (limit {state_dict.get('max_busy')}), "
            f"load {state_dict.get('load1')} on {state_dict.get('cores')} cores"
        )
        super().__init__(f"host pre-flight gate failed: {detail}")


def _limit(name: str, default: float) -> float:
    value = os.environ.get(name)
    return float(value) if value else default


def proc_stat_ticks(line: str) -> tuple[int, int]:
    """Return (busy, idle) ticks from the first line of Linux /proc/stat."""
    fields = [int(value) for value in line.split()[1:]]
    idle = fields[3] + fields[4]  # idle and iowait
    return sum(fields[:8]) - idle, idle  # guest time is already in user/nice


if sys.platform == "darwin":
    COUNTER_RANGE: int | None = 1 << 32
    _lib = ctypes.CDLL(None)
    _lib.mach_host_self.restype = ctypes.c_uint32
    _lib.host_processor_info.argtypes = [
        ctypes.c_uint32,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_uint32),
        ctypes.POINTER(ctypes.POINTER(ctypes.c_uint32)),
        ctypes.POINTER(ctypes.c_uint32),
    ]
    _lib.vm_deallocate.argtypes = [ctypes.c_uint32, ctypes.c_void_p, ctypes.c_size_t]
    _host = _lib.mach_host_self()
    _task = ctypes.c_uint32.in_dll(_lib, "mach_task_self_").value

    def ticks() -> tuple[int, int]:
        """Return (busy, idle) CPU ticks of all cores since boot on macOS."""
        cpus, count = ctypes.c_uint32(), ctypes.c_uint32()
        info = ctypes.POINTER(ctypes.c_uint32)()
        status = _lib.host_processor_info(  # 2 = PROCESSOR_CPU_LOAD_INFO
            _host, 2, ctypes.byref(cpus), ctypes.byref(info), ctypes.byref(count)
        )
        if status != 0:
            raise OSError(f"host_processor_info returned {status}")
        values = info[: count.value]  # per core: user, system, idle, nice
        _lib.vm_deallocate(_task, ctypes.cast(info, ctypes.c_void_p), count.value * 4)
        idle = sum(values[2::4])
        return sum(values) - idle, idle
else:
    COUNTER_RANGE = None

    def ticks() -> tuple[int, int]:
        """Return (busy, idle) CPU ticks of all cores since boot on Linux."""
        with open("/proc/stat", encoding="utf-8") as stat_file:
            return proc_stat_ticks(stat_file.readline())


def busy_between(
    start: tuple[int, int],
    end: tuple[int, int],
    counter_range: int | None = COUNTER_RANGE,
) -> float | None:
    """Share of all cores that was busy between two `ticks()` readings."""
    busy, idle = (
        (after - before) % counter_range if counter_range else after - before
        for before, after in zip(start, end)
    )
    total = busy + idle
    return round(busy / total, 4) if total > 0 else None


def read_cpu_governors(sysfs_root: str = "/sys") -> dict[str, Any]:
    """Read Linux cpufreq scaling governors and report whether all CPUs match."""
    pattern = os.path.join(sysfs_root, "devices/system/cpu/cpu[0-9]*/cpufreq/scaling_governor")
    paths = sorted(glob.glob(pattern))
    governors: list[str] = []
    for path in paths:
        try:
            value = Path(path).read_text(encoding="utf-8").strip()
            if value:
                governors.append(value)
        except OSError:
            continue
    unique = sorted(set(governors))
    return {
        "supported": len(governors) > 0,
        "governors": unique,
        "per_cpu_count": len(governors),
        "governor_match": len(unique) <= 1,
    }


def read_cpu_topology(sysfs_root: str = "/sys") -> dict[str, Any]:
    """Discover physical vs logical CPU topology on Linux (portable fallback elsewhere)."""
    logical = os.cpu_count() or 1
    cpu_dirs = sorted(glob.glob(os.path.join(sysfs_root, "devices/system/cpu/cpu[0-9]*")))
    physical_map: dict[tuple[str, str], list[int]] = {}
    for cpu_dir in cpu_dirs:
        base = os.path.basename(cpu_dir)
        suffix = base[3:]
        if not suffix.isdigit():
            continue
        cpu_id = int(suffix)
        pkg_path = os.path.join(cpu_dir, "topology/physical_package_id")
        core_path = os.path.join(cpu_dir, "topology/core_id")
        try:
            pkg = Path(pkg_path).read_text(encoding="utf-8").strip()
            core = Path(core_path).read_text(encoding="utf-8").strip()
            physical_map.setdefault((pkg, core), []).append(cpu_id)
        except OSError:
            continue
    if not physical_map:
        return {
            "logical_cores": logical,
            "physical_cores": logical,
            "primary_cpus": list(range(logical)),
            "smt_groups": [[i] for i in range(logical)],
        }
    smt_groups = [sorted(cpus) for _, cpus in sorted(physical_map.items())]
    primary_cpus = [group[0] for group in smt_groups]
    return {
        "logical_cores": logical,
        "physical_cores": len(smt_groups),
        "primary_cpus": primary_cpus,
        "smt_groups": smt_groups,
    }


def taskset_prefix(cpus: list[int] | None) -> list[str]:
    """Build a `taskset -c ...` command prefix if requested and available."""
    if not cpus:
        return []
    taskset_bin = shutil.which("taskset")
    if not taskset_bin:
        return []
    spec = ",".join(str(int(c)) for c in cpus)
    return [taskset_bin, "-c", spec]


def read_package_temp_c(sysfs_root: str = "/sys") -> dict[str, Any]:
    """Read CPU/package temperature in Celsius from Linux thermal zones or hwmon."""
    zones_dir = os.path.join(sysfs_root, "class/thermal")
    preferred_types = ("x86_pkg_temp", "coretemp", "k10temp", "zenpower", "cpu-thermal", "soc_thermal")
    preferred_readings: list[tuple[str, float]] = []
    other_readings: list[tuple[str, float]] = []
    for zone in sorted(glob.glob(os.path.join(zones_dir, "thermal_zone*"))):
        temp_path = os.path.join(zone, "temp")
        type_path = os.path.join(zone, "type")
        try:
            raw = int(Path(temp_path).read_text(encoding="utf-8").strip())
            zone_type = Path(type_path).read_text(encoding="utf-8").strip()
        except (OSError, ValueError):
            continue
        temp_c = raw / 1000.0 if abs(raw) >= 1000 else float(raw)
        if temp_c <= -40.0 or temp_c >= 150.0:
            continue
        if any(pref in zone_type.lower() for pref in preferred_types):
            preferred_readings.append((zone_type, round(temp_c, 2)))
        else:
            other_readings.append((zone_type, round(temp_c, 2)))
    chosen = preferred_readings or other_readings
    if not chosen:
        return {"supported": False, "temp_c": None, "sensor": None, "all_sensors": []}
    sensor, max_temp = max(chosen, key=lambda item: item[1])
    return {
        "supported": True,
        "temp_c": max_temp,
        "sensor": sensor,
        "all_sensors": [{"sensor": s, "temp_c": t} for s, t in chosen],
    }


def read_throttle_counts(sysfs_root: str = "/sys") -> dict[str, Any]:
    """Read Linux CPU package/core thermal throttle counters across all CPUs."""
    pkg_paths = sorted(glob.glob(os.path.join(sysfs_root, "devices/system/cpu/cpu[0-9]*/thermal_throttle/package_throttle_count")))
    core_paths = sorted(glob.glob(os.path.join(sysfs_root, "devices/system/cpu/cpu[0-9]*/thermal_throttle/core_throttle_count")))
    pkg_vals: list[int] = []
    core_vals: list[int] = []
    for path in pkg_paths:
        try:
            pkg_vals.append(int(Path(path).read_text(encoding="utf-8").strip()))
        except (OSError, ValueError):
            continue
    for path in core_paths:
        try:
            core_vals.append(int(Path(path).read_text(encoding="utf-8").strip()))
        except (OSError, ValueError):
            continue
    if not pkg_vals and not core_vals:
        return {"supported": False, "package": None, "core": None}
    # Package throttle count is shared per socket; taking max avoids multi-counting logical threads.
    return {
        "supported": True,
        "package": max(pkg_vals) if pkg_vals else 0,
        "core": sum(core_vals) if core_vals else 0,
    }


def throttle_delta(before: dict[str, Any], after: dict[str, Any]) -> dict[str, Any]:
    """Compute non-negative thermal throttle counter delta between two snapshots."""
    if not before.get("supported") or not after.get("supported"):
        return {"supported": False, "package": None, "core": None}
    pkg_b = before.get("package")
    pkg_a = after.get("package")
    core_b = before.get("core")
    core_a = after.get("core")
    return {
        "supported": True,
        "package": (pkg_a - pkg_b) if (pkg_b is not None and pkg_a is not None) else None,
        "core": (core_a - core_b) if (core_b is not None and core_a is not None) else None,
    }


def pair_temp_matched(
    first_temp_c: float | None,
    second_temp_c: float | None,
    max_delta_c: float = DEFAULT_MAX_PAIR_TEMP_DELTA_C,
) -> tuple[bool, float | None]:
    """Verify two arms of a pair started within `max_delta_c` of each other."""
    if first_temp_c is None or second_temp_c is None:
        return True, None
    delta = round(abs(second_temp_c - first_temp_c), 3)
    return delta <= max_delta_c, delta


def state(
    window_s: float = 1.0,
    *,
    max_busy: float | None = None,
    max_load_per_core: float | None = None,
    max_start_temp_c: float | None = None,
    expected_governor: str | None = None,
    pair_ref_temp_c: float | None = None,
    max_pair_temp_delta_c: float | None = None,
    sysfs_root: str = "/sys",
) -> dict[str, Any]:
    """Measure the host over `window_s` seconds and evaluate all pre-flight gates."""
    cores = os.cpu_count() or 1
    start = ticks()
    if window_s > 0:
        time.sleep(window_s)
    busy = busy_between(start, ticks())
    load1, load5, load15 = os.getloadavg()
    lim_busy = _limit("PT_MAX_BUSY", DEFAULT_MAX_BUSY) if max_busy is None else max_busy
    lim_load = _limit("PT_MAX_LOAD_PER_CORE", DEFAULT_MAX_LOAD_PER_CORE) if max_load_per_core is None else max_load_per_core
    lim_temp = _limit("PT_MAX_START_TEMP_C", DEFAULT_MAX_START_TEMP_C) if max_start_temp_c is None else max_start_temp_c
    lim_pair_delta = (
        _limit("PT_MAX_PAIR_TEMP_DELTA_C", DEFAULT_MAX_PAIR_TEMP_DELTA_C)
        if max_pair_temp_delta_c is None
        else max_pair_temp_delta_c
    )

    gov = read_cpu_governors(sysfs_root)
    thermal = read_package_temp_c(sysfs_root)
    throttles = read_throttle_counts(sysfs_root)

    failures: list[str] = []
    if busy is None or busy > lim_busy:
        failures.append(f"busy {busy} > {lim_busy}")
    if load1 / cores > lim_load:
        failures.append(f"load1/core {load1 / cores:.3f} > {lim_load}")
    if gov["supported"] and not gov["governor_match"]:
        failures.append(f"mismatched CPU governors: {gov['governors']}")
    if expected_governor and gov["supported"] and gov["governors"] != [expected_governor]:
        failures.append(f"CPU governor {gov['governors']} != [{expected_governor}]")
    temp_c = thermal["temp_c"]
    if temp_c is not None and temp_c >= lim_temp:
        failures.append(f"package temp {temp_c}C >= {lim_temp}C")
    pair_ok, pair_delta = pair_temp_matched(pair_ref_temp_c, temp_c, lim_pair_delta)
    if not pair_ok:
        failures.append(f"pair start temp delta {pair_delta}C > {lim_pair_delta}C")

    return {
        "epoch": round(time.time(), 3),
        "cores": cores,
        "busy": busy,
        "busy_window_s": window_s,
        "load1": round(load1, 2),
        "load5": round(load5, 2),
        "load15": round(load15, 2),
        "max_busy": lim_busy,
        "max_load_per_core": lim_load,
        "max_start_temp_c": lim_temp,
        "max_pair_temp_delta_c": lim_pair_delta,
        "governor": gov,
        "thermal": thermal,
        "throttles": throttles,
        "pair_temp_delta_c": pair_delta,
        "gate_failures": failures,
        "quiet": len(failures) == 0,
    }


def require_quiet(
    wait_s: float = 0.0,
    poll_s: float = 5.0,
    window_s: float = 1.0,
    **gate_kwargs: Any,
) -> dict[str, Any]:
    """Wait up to `wait_s` seconds for all host pre-flight gates to pass."""
    deadline = time.monotonic() + wait_s
    while True:
        now = state(window_s, **gate_kwargs)
        if now["quiet"]:
            return now
        if time.monotonic() >= deadline:
            raise BusyHost(now)
        time.sleep(poll_s)


def _read_cpu_model() -> str:
    if sys.platform == "linux":
        try:
            for line in Path("/proc/cpuinfo").read_text(encoding="utf-8", errors="replace").splitlines():
                if line.lower().startswith("model name"):
                    return line.split(":", 1)[1].strip()
        except OSError:
            pass
    elif sys.platform == "darwin":
        try:
            out = subprocess.check_output(["sysctl", "-n", "machdep.cpu.brand_string"], text=True).strip()
            if out:
                return out
        except (OSError, subprocess.CalledProcessError):
            pass
    return platform.processor() or platform.machine() or "unknown"


def _read_ram_bytes() -> int | None:
    if sys.platform == "linux":
        try:
            for line in Path("/proc/meminfo").read_text(encoding="utf-8").splitlines():
                if line.startswith("MemTotal:"):
                    parts = line.split()
                    return int(parts[1]) * 1024
        except (OSError, ValueError):
            return None
    elif sys.platform == "darwin":
        try:
            return int(subprocess.check_output(["sysctl", "-n", "hw.memsize"], text=True).strip())
        except (OSError, ValueError, subprocess.CalledProcessError):
            return None
    return None


def _read_filesystem_type(path: str) -> str:
    if sys.platform == "linux":
        try:
            out = subprocess.check_output(["stat", "-f", "-c", "%T", path], text=True).strip()
            if out:
                return out
        except (OSError, subprocess.CalledProcessError):
            pass
    return "apfs" if sys.platform == "darwin" else "unknown"


def collect_target_info(
    workdir: str = ".",
    *,
    affinity_cpus: list[int] | None = None,
    network_mode: str = "loopback",
    network_profile: str | None = None,
    max_start_temp_c: float = DEFAULT_MAX_START_TEMP_C,
    max_pair_temp_delta_c: float = DEFAULT_MAX_PAIR_TEMP_DELTA_C,
    telemetry_artifact: str | None = None,
    sysfs_root: str = "/sys",
) -> dict[str, Any]:
    """Collect the `target` block for `BENCH.v1.json`."""
    topo = read_cpu_topology(sysfs_root)
    gov = read_cpu_governors(sysfs_root)
    prefix = taskset_prefix(affinity_cpus)
    return {
        "host": socket.gethostname(),
        "kernel": f"{platform.system()} {platform.release()} {platform.machine()}",
        "cpu": {
            "model": _read_cpu_model(),
            "logical_cores": topo["logical_cores"],
            "physical_cores": topo["physical_cores"],
            "governors": gov["governors"],
            "governor_match": gov["governor_match"],
        },
        "ram_bytes": _read_ram_bytes(),
        "filesystem": _read_filesystem_type(workdir),
        "affinity": {
            "enabled": bool(prefix),
            "cpus": [int(c) for c in (affinity_cpus or [])],
            "command_prefix": prefix,
        },
        "network": {
            "mode": network_mode,
            "profile": network_profile,
        },
        "thermal_policy": {
            "max_start_temp_c": max_start_temp_c,
            "max_pair_temp_delta_c": max_pair_temp_delta_c,
            "require_zero_throttle": True,
        },
        "telemetry_artifact": telemetry_artifact,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Check host quietness, governor, and thermal pre-flight gates.")
    parser.add_argument("--wait", type=float, default=0.0, help="Seconds to wait for a quiet host.")
    parser.add_argument("--window", type=float, default=1.0, help="Busy measurement window in seconds.")
    parser.add_argument("--max-temp", type=float, default=None, help="Maximum start temperature in Celsius.")
    parser.add_argument("--governor", type=str, default=None, help="Require a specific CPU governor.")
    args = parser.parse_args()
    try:
        info = require_quiet(
            wait_s=args.wait,
            window_s=args.window,
            max_start_temp_c=args.max_temp,
            expected_governor=args.governor,
        )
        print(json.dumps(info))
    except BusyHost as error:
        print(json.dumps(error.state))
        print(error, file=sys.stderr)
        raise SystemExit(EXIT_BUSY)


if __name__ == "__main__":
    main()
