"""Engine-scoped process-tree telemetry for Linux (/proc) with macOS fallback.

Samples ONLY the target engine PID and its descendant worker processes —
never the external HTTP verifier process. Reads:
- `/proc/<pid>/stat` (user/sys CPU ticks, thread count, RSS pages)
- `/proc/<pid>/smaps_rollup` (`Pss`, `Private_Dirty`, `Rss`)
- `/proc/<pid>/fd` (exact open file descriptor count for FD-leak deltas)
"""

from __future__ import annotations

import ctypes
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any


def parse_proc_stat(text: str, ticks_per_second: int, page_size: int) -> dict[str, Any]:
    """Parse one Linux `/proc/<pid>/stat` line."""
    # Field 2 (comm) is in parentheses and can itself contain spaces or ')'.
    after_comm = text.rsplit(")", 1)[1].split()
    state = after_comm[0]
    ppid = int(after_comm[1])
    utime_ticks = int(after_comm[11])
    stime_ticks = int(after_comm[12])
    num_threads = int(after_comm[17])
    rss_pages = int(after_comm[21])
    return {
        "state": state,
        "ppid": ppid,
        "user_s": utime_ticks / float(ticks_per_second),
        "system_s": stime_ticks / float(ticks_per_second),
        "threads": num_threads,
        "rss_bytes": rss_pages * page_size,
        "exited": state in ("Z", "X"),
    }


def parse_smaps_rollup(text: str) -> dict[str, int]:
    """Parse Linux `/proc/<pid>/smaps_rollup` memory metrics into bytes."""
    wanted = {
        "Rss": "rss_bytes",
        "Pss": "pss_bytes",
        "Private_Dirty": "private_dirty_bytes",
        "Shared_Clean": "shared_clean_bytes",
        "Shared_Dirty": "shared_dirty_bytes",
    }
    out: dict[str, int] = {}
    for line in text.splitlines():
        if ":" not in line:
            continue
        key, rest = line.split(":", 1)
        field = wanted.get(key.strip())
        if not field:
            continue
        parts = rest.strip().split()
        if not parts:
            continue
        try:
            val = int(parts[0])
        except ValueError:
            continue
        unit = parts[1].lower() if len(parts) > 1 else "kb"
        mult = 1024 if unit == "kb" else (1024 * 1024 if unit == "mb" else 1)
        out[field] = val * mult
    return out


def _descendant_pids_linux(root_pid: int, proc_root: str = "/proc") -> list[int]:
    """Return [root_pid, ...descendants] from `/proc/<pid>/task/*/children`."""
    seen: list[int] = []
    queue = [int(root_pid)]
    visited: set[int] = set()
    while queue:
        pid = queue.pop(0)
        if pid in visited:
            continue
        proc_dir = Path(proc_root) / str(pid)
        if not proc_dir.is_dir():
            continue
        visited.add(pid)
        seen.append(pid)
        task_dir = proc_dir / "task"
        try:
            for tid_entry in task_dir.iterdir():
                children_file = tid_entry / "children"
                try:
                    raw = children_file.read_text(encoding="utf-8").strip()
                except OSError:
                    continue
                for tok in raw.split():
                    if tok.isdigit():
                        child_pid = int(tok)
                        if child_pid not in visited:
                            queue.append(child_pid)
        except OSError:
            continue
    return seen


def _darwin_fd_count(pid: int) -> int | None:
    """Count open file descriptors on macOS via libproc PROC_PIDLISTFDS."""
    if sys.platform != "darwin":
        return None
    try:
        libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        libproc.proc_pidinfo.argtypes = [
            ctypes.c_int,
            ctypes.c_int,
            ctypes.c_uint64,
            ctypes.c_void_p,
            ctypes.c_int,
        ]
        libproc.proc_pidinfo.restype = ctypes.c_int
        nbytes = libproc.proc_pidinfo(int(pid), 1, 0, None, 0)  # 1 = PROC_PIDLISTFDS
        if nbytes <= 0:
            return None
        return nbytes // 8  # sizeof(struct proc_fdinfo) == 8
    except OSError:
        return None


def count_open_fds(pid: int, proc_root: str = "/proc") -> int | None:
    """Count open file descriptors for a single PID (Linux `/proc/<pid>/fd` or macOS libproc)."""
    if sys.platform == "linux" or proc_root != "/proc":
        fd_dir = Path(proc_root) / str(pid) / "fd"
        try:
            return sum(1 for _ in fd_dir.iterdir())
        except OSError:
            return None
    if sys.platform == "darwin":
        return _darwin_fd_count(pid)
    return None


def _darwin_usage(pid: int) -> dict[str, Any] | None:
    """Best-effort macOS process CPU & footprint reading via libproc."""
    if sys.platform != "darwin":
        return None

    class _RusageV4(ctypes.Structure):
        _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [
            (name, ctypes.c_uint64)
            for name in (
                "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins",
                "wired_size", "resident_size", "phys_footprint", "proc_start_abstime",
                "proc_exit_abstime", "child_user_time", "child_system_time",
                "child_pkg_idle_wkups", "child_interrupt_wkups", "child_pageins",
                "child_elapsed_abstime", "diskio_bytesread", "diskio_byteswritten",
                "cpu_time_qos_default", "cpu_time_qos_maintenance", "cpu_time_qos_background",
                "cpu_time_qos_utility", "cpu_time_qos_legacy", "cpu_time_qos_user_initiated",
                "cpu_time_qos_user_interactive", "billed_system_time", "serviced_system_time",
                "logical_writes", "lifetime_max_phys_footprint", "instructions", "cycles",
                "billed_energy", "serviced_energy", "interval_max_phys_footprint", "runnable_time",
            )
        ]

    class _Timebase(ctypes.Structure):
        _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]

    try:
        libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
        libproc.proc_pid_rusage.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_void_p]
        libproc.proc_pid_rusage.restype = ctypes.c_int
        tb = _Timebase()
        ctypes.CDLL("/usr/lib/libSystem.dylib").mach_timebase_info(ctypes.byref(tb))
        scale = tb.numer / tb.denom / 1e9
        info = _RusageV4()
        if libproc.proc_pid_rusage(pid, 4, ctypes.byref(info)) != 0:
            return None
        return {
            "user_s": info.user_time * scale,
            "system_s": info.system_time * scale,
            "rss_bytes": int(info.resident_size),
            "pss_bytes": int(info.phys_footprint),
            "private_dirty_bytes": int(info.phys_footprint),
            "threads": None,
            "fd_count": _darwin_fd_count(pid),
        }
    except OSError:
        return None


def sample_process_tree(
    root_pid: int,
    *,
    exclude_pids: set[int] | None = None,
    proc_root: str = "/proc",
    ticks_per_second: int | None = None,
    page_size: int | None = None,
) -> dict[str, Any] | None:
    """Take one aggregate telemetry snapshot of `root_pid` and its descendants."""
    excluded = set(exclude_pids or ())
    if sys.platform != "linux" and proc_root == "/proc":
        mac = _darwin_usage(root_pid)
        if mac is None:
            return None
        return {
            "ts": round(time.time(), 4),
            "pids": [root_pid],
            "user_s": round(mac["user_s"], 6),
            "system_s": round(mac["system_s"], 6),
            "cpu_s": round(mac["user_s"] + mac["system_s"], 6),
            "rss_bytes": mac["rss_bytes"],
            "pss_bytes": mac["pss_bytes"],
            "private_dirty_bytes": mac["private_dirty_bytes"],
            "threads": mac["threads"],
            "fd_count": mac["fd_count"],
        }

    hz = ticks_per_second or int(os.sysconf("SC_CLK_TCK"))
    pg = page_size or int(os.sysconf("SC_PAGESIZE"))
    pids = [p for p in _descendant_pids_linux(root_pid, proc_root=proc_root) if p not in excluded]
    if not pids:
        return None

    sampled_pids: list[int] = []
    user_s = 0.0
    system_s = 0.0
    rss_total = 0
    pss_total = 0
    priv_dirty_total = 0
    has_smaps = False
    threads_total = 0
    fd_total = 0
    fd_missing_any = False

    for pid in pids:
        stat_path = Path(proc_root) / str(pid) / "stat"
        try:
            st = parse_proc_stat(stat_path.read_text(encoding="utf-8"), hz, pg)
        except (OSError, ValueError, IndexError):
            # Fail closed: never report remaining PIDs' CPU/memory/FD totals as a complete tree sample.
            return None
        sampled_pids.append(pid)
        user_s += st["user_s"]
        system_s += st["system_s"]
        threads_total += st["threads"]
        rss_pid = st["rss_bytes"]

        rollup_path = Path(proc_root) / str(pid) / "smaps_rollup"
        try:
            rollup = parse_smaps_rollup(rollup_path.read_text(encoding="utf-8"))
            if rollup:
                has_smaps = True
                rss_pid = rollup.get("rss_bytes", rss_pid)
                pss_total += rollup.get("pss_bytes", 0)
                priv_dirty_total += rollup.get("private_dirty_bytes", 0)
        except OSError:
            pass
        rss_total += rss_pid

        fds = count_open_fds(pid, proc_root=proc_root)
        if fds is None:
            fd_missing_any = True
        else:
            fd_total += fds

    if not sampled_pids:
        return None

    return {
        "ts": round(time.time(), 4),
        "pids": sampled_pids,
        "user_s": round(user_s, 6),
        "system_s": round(system_s, 6),
        "cpu_s": round(user_s + system_s, 6),
        "rss_bytes": rss_total,
        "pss_bytes": pss_total if has_smaps else None,
        "private_dirty_bytes": priv_dirty_total if has_smaps else None,
        "threads": threads_total,
        "fd_count": fd_total if not fd_missing_any else None,
    }


class ProcessTreeSampler:
    """Periodic background sampler scoped strictly to the engine PID tree."""

    def __init__(
        self,
        root_pid: int,
        *,
        interval_s: float = 0.1,
        exclude_pids: set[int] | None = None,
        proc_root: str = "/proc",
    ) -> None:
        self.root_pid = int(root_pid)
        self.interval_s = interval_s
        self.exclude_pids = set(exclude_pids or ())
        self.proc_root = proc_root
        self.samples: list[dict[str, Any]] = []
        self.start_sample: dict[str, Any] | None = None
        self.end_sample: dict[str, Any] | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        first = sample_process_tree(
            self.root_pid,
            exclude_pids=self.exclude_pids,
            proc_root=self.proc_root,
        )
        self.start_sample = first
        if first is not None:
            self.samples.append(first)
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        while not self._stop.wait(self.interval_s):
            snap = sample_process_tree(
                self.root_pid,
                exclude_pids=self.exclude_pids,
                proc_root=self.proc_root,
            )
            if snap is not None:
                self.samples.append(snap)

    def stop(self) -> dict[str, Any]:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        final = sample_process_tree(
            self.root_pid,
            exclude_pids=self.exclude_pids,
            proc_root=self.proc_root,
        )
        self.end_sample = final
        if final is not None:
            self.samples.append(final)
        return self.summarize()

    def summarize(self) -> dict[str, Any]:
        endpoints_complete = (self.start_sample is not None) and (self.end_sample is not None)
        if not self.samples:
            return {
                "sample_count": 0,
                "endpoints_complete": False,
                "cpu_s_delta": None,
                "rss_peak_bytes": None,
                "pss_peak_bytes": None,
                "private_dirty_peak_bytes": None,
                "threads_peak": None,
                "fd_start": None,
                "fd_end": None,
                "fd_delta": None,
                "samples": [],
            }

        def _max_int(key: str) -> int | None:
            vals = [s[key] for s in self.samples if s.get(key) is not None]
            return max(vals) if vals else None

        cpu_delta = None
        if (
            endpoints_complete
            and self.start_sample is not None
            and self.end_sample is not None
            and self.start_sample.get("cpu_s") is not None
            and self.end_sample.get("cpu_s") is not None
        ):
            cpu_delta = round(max(0.0, self.end_sample["cpu_s"] - self.start_sample["cpu_s"]), 6)
        fd_start = self.start_sample.get("fd_count") if self.start_sample is not None else None
        fd_end = self.end_sample.get("fd_count") if self.end_sample is not None else None
        fd_delta = (
            (fd_end - fd_start)
            if (endpoints_complete and fd_start is not None and fd_end is not None)
            else None
        )
        return {
            "sample_count": len(self.samples),
            "endpoints_complete": endpoints_complete,
            "cpu_s_delta": cpu_delta,
            "rss_peak_bytes": _max_int("rss_bytes"),
            "pss_peak_bytes": _max_int("pss_bytes"),
            "private_dirty_peak_bytes": _max_int("private_dirty_bytes"),
            "threads_peak": _max_int("threads"),
            "fd_start": fd_start,
            "fd_end": fd_end,
            "fd_delta": fd_delta,
            "samples": self.samples,
        }
