#!/usr/bin/env python3
"""Herdr Control collector: gathers system, tailscale, ports, usage, limits, and installed CLIs."""

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import closing
import ctypes
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
import hashlib
import heapq
import ipaddress
import json
import mmap
import os
from pathlib import Path
import platform
from queue import Empty, Queue
import re
import shutil
import shlex
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
from threading import Event, Lock, Thread, Timer
import time
import urllib.error
import urllib.request
from urllib.parse import urlsplit


IS_WINDOWS = os.name == "nt"
IS_MACOS = sys.platform == "darwin"
IS_LINUX = sys.platform.startswith("linux")
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if IS_WINDOWS else 0

CMD_TIMEOUT = 5
MAX_COMMAND_BYTES = 4 * 1024 * 1024
MAX_LOG_LINE_BYTES = 8 * 1024 * 1024
CPU_SAMPLE_SECONDS = 0.25
CODEX_LIMIT_TAIL_BYTES = 32 * 1024 * 1024
OPENCODE_LIMIT_TAIL_BYTES = 2 * 1024 * 1024
OPENCODE_USAGE_URL = "https://opencode.ai/inference/go/v1/usage"
OPENCODE_USAGE_TIMEOUT = 5
OPENCODE_USAGE_INTERVAL = 60
OPENCODE_USAGE_MAX_BYTES = 64 * 1024
# API window name, normalized key, window minutes.
OPENCODE_USAGE_WINDOWS = (("rolling", "five", 300), ("weekly", "week", 10080), ("monthly", "month", 43200))
# Local OpenCode credential discovery. Values come from the user's own store and are never logged.
OPENCODE_GO_PROVIDER = "opencode-go"
OPENCODE_GO_KEY_LOOKUP_ENV = "HERDR_CONTROL_OPENCODE_KEY_LOOKUP"
OPENCODE_GO_CREDENTIAL_TABLES = ("credential", "credentials")
OPENCODE_GO_API_TYPES = ("key", "api")
OPENCODE_GO_MAX_KEY_CHARS = 8192
PROVIDER_SCAN_SECONDS = {"claude": 3, "codex": 1.5, "antigravity": 1.5, "opencode": 1.5, "limits.codex": 0.5}
# 5: Claude transcript rows for DeepSeek models are reported as OpenCode Go usage.
USAGE_CACHE_VERSION = 5
MAX_ERROR_CHARS = 200
MAX_PROBE_BYTES = 256 * 1024
DOCKER_PS_FIELDS = ("ID", "Names", "Name", "Image", "State", "Status", "Ports")
DOCKER_STATS_FIELDS = ("ID", "Container", "Name", "CPUPerc", "MemUsage", "MemPerc", "NetIO")
# Each program is asked at most once per ASK_INTERVAL; "Refresh" may ask again after ASK_FRESH_INTERVAL.
ASK_INTERVAL = 300
ASK_FRESH_INTERVAL = 10
ASK_TIMEOUT = 15
ASK_LOCK_STALE = 60
ASK_CACHE_VERSION = 2
ASK_CACHE_FILES = {"claude": "claude-usage.json", "codex": "codex-quota.json", "antigravity": "antigravity-quota.json"}
MODEL_WINDOWS_MAX = 4
SAME_RESET_S = 300
RUN_DEADLINE = 45
# With an API key in its environment a program reports (or bills) the key instead of the plan.
API_KEY_RE = re.compile(r"(ANTHROPIC|OPENAI|CODEX|GEMINI|GOOGLE)_(\w+_)?(API_KEY|AUTH_TOKEN)", re.IGNORECASE)
SIGN_IN_RE = re.compile(r"\b(auth\w*|log(ged)? ?in|sign(ed)? ?in)\b", re.IGNORECASE)
# agy starts a detached `--bg-updater` with a console window of its own. This variable stops it, known from 1.6.2 on.
AGY_NO_UPDATE_ENV = "AGY_CLI_DISABLE_AUTO_UPDATE"
AGY_MIN_VERSION_WINDOWS = (1, 6, 2)
# A control request: the CLI answers with its quota state. No message is sent and no model turn runs.
CLAUDE_USAGE_REQUEST = {
    "type": "control_request",
    "request_id": "u1",
    "request": {"subtype": "get_usage", "skip_behaviors": True},
}
CODEX_USAGE_REQUESTS = (
    {"id": 1, "method": "initialize", "params": {
        "clientInfo": {"name": "herdr-control", "title": None, "version": "1"}, "capabilities": None}},
    {"method": "initialized"},
    {"id": 2, "method": "account/rateLimits/read", "params": {"excludeResetCreditDetails": True}},
)


LIMIT_PROVIDERS = ("claude", "codex", "antigravity", "opencode")
RETENTION_DAYS = 31
NETWORK_RETENTION_DAYS = 62
MAX_GAP_S = 300
AGY_LIVE_WINDOW_S = 90
UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

WIN_SKIP_PROCS = frozenset({"system", "svchost", "lsass", "wininit", "services", "spoolsv"})
SKIP_IFACE_PREFIXES = (
    "tailscale",
    "utun",
    "docker",
    "veth",
    "br-",
    "podman",
    "cni",
    "virbr",
    "vethernet",
)
ALLOWED_LOW_PORTS = frozenset({22, 80, 443})
TAILSCALE_V4_NET = ipaddress.ip_network("100.64.0.0/10")
TAILSCALE_V6_NET = ipaddress.ip_network("fd7a:115c:a1e0::/48")

TS_PING_RE = re.compile(r"\bin\s+([0-9]+(?:\.[0-9]+)?)\s*(ms|s|us|µs)\b")
TIMESTAMP_RE = re.compile(r'"timestamp"\s*:\s*"([^"]+)"')
MAC_PAGE_SIZE_RE = re.compile(r"page size of (\d+) bytes")
LSOF_LISTEN_RE = re.compile(
    r"^(\S+)\s+(\d+)\s+\S+\s+\S+\s+(IPv[46])\s+\S+\s+\S+\s+TCP\s+(\S+)\s+\(LISTEN\)"
)
SS_PROC_RE = re.compile(r'\("([^"]+)",pid=(\d+)')


def _now_iso():
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _run(cmd, timeout=CMD_TIMEOUT, input_text=None, cwd=None):
    """Drain both pipes concurrently, with a combined byte limit and deadline."""
    deadline = time.monotonic() + timeout
    output = (bytearray(), bytearray())
    done, lock = Event(), Lock()
    readers = 2
    failures = []

    def drain(pipe, buffer):
        nonlocal readers
        try:
            with pipe:
                while not done.is_set():
                    block = pipe.read(65536)
                    if not block:
                        break
                    with lock:
                        if len(output[0]) + len(output[1]) + len(block) > MAX_COMMAND_BYTES:
                            failures.append(_CommandOutputLimit())
                            done.set()
                            break
                        buffer.extend(block)
        except OSError as exc:
            with lock:
                failures.append(exc)
                done.set()
        finally:
            with lock:
                readers -= 1
                if not readers:
                    done.set()

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            stdin=subprocess.PIPE if input_text is not None else None,
                            cwd=cwd, bufsize=0, creationflags=CREATE_NO_WINDOW)
    try:
        for pipe, buffer in zip((proc.stdout, proc.stderr), output):
            Thread(target=drain, args=(pipe, buffer), daemon=True).start()
        if input_text is not None:
            try:
                proc.stdin.write(input_text.encode("utf-8", "replace"))
                proc.stdin.close()
            except (OSError, ValueError):
                try:
                    proc.stdin.close()
                except OSError:
                    pass
        if not done.wait(max(0, deadline - time.monotonic())):
            raise subprocess.TimeoutExpired(cmd, timeout)
        if failures:
            raise failures[0]
        returncode = proc.wait(timeout=max(0, deadline - time.monotonic()))
    finally:
        # A descendant may still hold an inherited pipe. Only its reader closes it.
        done.set()
        if proc.poll() is None:
            proc.kill()
            proc.wait()
    stdout, stderr = (buffer.decode("utf-8", "replace") for buffer in output)
    return subprocess.CompletedProcess(cmd, returncode, stdout, stderr)


class _CommandOutputLimit(subprocess.SubprocessError):
    pass


def _get_cache_dir():
    """Return the OS-appropriate cache directory for herdr-control."""
    if IS_WINDOWS:
        local_app = os.environ.get("LOCALAPPDATA")
        base = Path(local_app) if local_app else (Path.home() / "AppData" / "Local")
        return base / "herdr-control"
    return Path.home() / ".cache" / "herdr-control"


def _is_link(info):
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    )


def _checked_path(path, check_type):
    path = Path(path)
    for parent in reversed(path.parents):
        info = parent.lstat()
        if _is_link(info) or not stat.S_ISDIR(info.st_mode):
            raise OSError("unsafe parent directory")
    info = path.lstat()
    if _is_link(info) or not check_type(info.st_mode):
        raise OSError("unsafe path")
    return info


def _open_input(path):
    before = _checked_path(path, stat.S_ISREG)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags | getattr(os, "O_BINARY", 0))
    try:
        after = os.fstat(fd)
        if not stat.S_ISREG(after.st_mode) or not os.path.samestat(before, after):
            raise OSError("input changed during open")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def _read_json_file(path, max_bytes=MAX_COMMAND_BYTES):
    try:
        with _open_input(path) as f:
            data = f.read(max_bytes + 1)
        if len(data) <= max_bytes:
            return json.loads(data)
    except (OSError, ValueError, RecursionError):
        return None


def _check_cache_dir(directory):
    info = _checked_path(directory, stat.S_ISDIR)
    if os.name != "nt":
        if info.st_uid != os.geteuid():
            raise OSError("cache directory has a different owner")
        if stat.S_IMODE(info.st_mode) != 0o700:
            fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                if not os.path.samestat(info, os.fstat(fd)):
                    raise OSError("cache directory changed during open")
                os.fchmod(fd, 0o700)
            finally:
                os.close(fd)
    return info


def _make_cache_dir(directory):
    try:
        _checked_path(directory, stat.S_ISDIR)
    except FileNotFoundError:
        _make_cache_dir(directory.parent)
        directory.mkdir(mode=0o700, exist_ok=True)


def _read_cache(path):
    try:
        _check_cache_dir(path.parent)
    except OSError:
        return None
    return _read_json_file(path, 16 * 1024 * 1024)


def _write_json_atomic(path, data):
    """Replace a regular cache file using an exclusive temporary file."""
    directory = path.parent
    tmp = None
    tmp_info = None
    directory_fd = None
    try:
        _make_cache_dir(directory)
        info = _check_cache_dir(directory)
        if os.name != "nt":
            directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            if not os.path.samestat(info, os.fstat(directory_fd)):
                return False
        try:
            _checked_path(path, stat.S_ISREG)
        except FileNotFoundError:
            pass
        fd, tmp = tempfile.mkstemp(dir=directory)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            tmp_info = os.fstat(f.fileno())
            json.dump(data, f, separators=(",", ":"))
        if directory_fd is None:
            current = _check_cache_dir(directory)
            if not os.path.samestat(info, current) or not os.path.samestat(tmp_info, os.lstat(tmp)):
                return False
            os.replace(tmp, path)
        else:
            name = Path(tmp).name
            if not os.path.samestat(tmp_info, os.lstat(name, dir_fd=directory_fd)):
                return False
            # Replace does not dereference the destination, even if it was swapped.
            os.replace(name, path.name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
        tmp = None
        return True
    except OSError:
        return False
    finally:
        if tmp is not None and tmp_info is not None:
            try:
                if os.path.samestat(tmp_info, os.lstat(tmp)):
                    os.unlink(tmp)
            except OSError:
                pass
        if directory_fd is not None:
            os.close(directory_fd)


def _cache_key(provider, path):
    return f"{provider}::{hashlib.sha256(os.fsencode(path)).hexdigest()}"


def _parse_iso_to_epoch(ts_str):
    """Parse an ISO-8601 timestamp string into (epoch_seconds, local_date_str)."""
    if not ts_str or not isinstance(ts_str, str):
        return None, None
    s = ts_str.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(s)
    except ValueError:
        return None, None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp(), dt.astimezone().date().isoformat()


def _epoch_to_local_date(epoch_s):
    return datetime.fromtimestamp(epoch_s, tz=timezone.utc).astimezone().date().isoformat()


def _parse_any_ts(val):
    """Convert epoch s/ms or ISO string to (epoch_seconds, local_date_str)."""
    if val is None:
        return None, None
    if isinstance(val, (int, float)):
        sec = float(val) / 1000.0 if val > 1e12 else float(val)
        if sec <= 0:
            return None, None
        return sec, _epoch_to_local_date(sec)
    if isinstance(val, str):
        s = val.strip()
        if s.isdigit():
            return _parse_any_ts(int(s))
        return _parse_iso_to_epoch(s)
    return None, None


def _project_from_cwd(cwd):
    """Extract the last path segment from a Windows or POSIX directory path."""
    if not cwd or not isinstance(cwd, str):
        return ""
    cleaned = cwd.strip().rstrip("/" + chr(92)).replace(chr(92), "/")
    if not cleaned:
        return ""
    return cleaned.rsplit("/", 1)[-1]


def _short_err(prefix, exc):
    if isinstance(exc, _CommandOutputLimit):
        detail = "command output limit exceeded"
    elif isinstance(exc, subprocess.TimeoutExpired):
        detail = "command timed out"
    else:
        detail = type(exc).__name__[:80]
    return f"{prefix[:MAX_ERROR_CHARS - len(detail) - 2]}: {detail}"


class _ScanExpired(Exception):
    pass


class _ScanBudget:
    def __init__(self, provider, notes):
        self.provider = provider
        self.notes = notes
        self.deadline = time.monotonic() + PROVIDER_SCAN_SECONDS[provider]
        self.skipped = 0

    def report(self, pending, record_kind):
        if pending:
            self.notes.append(f"{self.provider}: {pending} files pending")
        if self.skipped:
            plural = "" if self.skipped == 1 else "s"
            self.notes.append(f"{self.provider}: {self.skipped} oversized {record_kind}{plural} skipped")

    def expired(self):
        return time.monotonic() >= self.deadline

    def check(self):
        if self.expired():
            raise _ScanExpired

    def log_lines(self, path):
        with _open_input(path) as fh:
            while True:
                self.check()
                line = fh.readline(MAX_LOG_LINE_BYTES + 1)
                if not line:
                    break
                if len(line) > MAX_LOG_LINE_BYTES:
                    self.skipped += 1
                    while line and not line.endswith(b"\n"):
                        self.check()
                        line = fh.readline(MAX_LOG_LINE_BYTES + 1)
                    continue
                yield line.decode("utf-8", "replace")

    def sqlite_rows(self, cursor):
        for row in cursor:
            self.check()
            yield row
        self.check()


def _newest_log_lines(path, max_bytes, budget=None):
    with _open_input(path) as fh:
        start = max(0, fh.seek(0, os.SEEK_END) - max_bytes)
        if start:
            fh.seek(start - 1)
        partial = start > 0 and fh.read(1) != b"\n"
        fh.seek(start)
        data = fh.read(max_bytes)
    end = len(data)
    while end > 0:
        if budget is not None:
            budget.check()
        newline = data.rfind(b"\n", 0, end)
        if newline < 0 and partial:
            break
        if 0 < end - newline - 1 <= MAX_LOG_LINE_BYTES:
            yield data[newline + 1:end].decode("utf-8", "replace")
        end = newline


# ---------------------------------------------------------------------------
# System metrics
# ---------------------------------------------------------------------------

def _cpu_percent(before, after):
    total = after[0] - before[0]
    idle = after[1] - before[1]
    if total <= 0:
        return 0.0
    return round(max(0.0, min(100.0, 100.0 * (total - idle) / total)), 1)


def _sample_cpu_percent(read_times):
    before = read_times()
    time.sleep(CPU_SAMPLE_SECONDS)
    return _cpu_percent(before, read_times())


def _used_memory(total, available):
    return max(0, total - available)


def _read_windows_cpu_times(kernel32):
    idle, kernel, user = (wintypes.FILETIME() for _ in range(3))
    if not kernel32.GetSystemTimes(ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user)):
        raise ctypes.WinError(ctypes.get_last_error())
    idle_ticks, kernel_ticks, user_ticks = (
        (t.dwHighDateTime << 32) | t.dwLowDateTime for t in (idle, kernel, user)
    )
    # GetSystemTimes includes idle time in the kernel counter.
    return kernel_ticks + user_ticks, idle_ticks


class _MemoryStatusEx(ctypes.Structure):
    _fields_ = [
        ("length", wintypes.DWORD),
        ("memory_load", wintypes.DWORD),
        ("total_phys", ctypes.c_uint64),
        ("avail_phys", ctypes.c_uint64),
        ("total_page_file", ctypes.c_uint64),
        ("avail_page_file", ctypes.c_uint64),
        ("total_virtual", ctypes.c_uint64),
        ("avail_virtual", ctypes.c_uint64),
        ("avail_extended_virtual", ctypes.c_uint64),
    ]


def _read_windows_memory(kernel32):
    memory = _MemoryStatusEx(length=ctypes.sizeof(_MemoryStatusEx))
    if not kernel32.GlobalMemoryStatusEx(ctypes.byref(memory)):
        raise ctypes.WinError(ctypes.get_last_error())
    return memory.total_phys, _used_memory(memory.total_phys, memory.avail_phys)


def _collect_system_windows():
    # Take both CPU samples before launching the PowerShell metadata query.
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    cpu_pct = _sample_cpu_percent(lambda: _read_windows_cpu_times(kernel32))
    ram_total_b, ram_used_b = _read_windows_memory(kernel32)
    ps_cmd = (
        "$os = Get-CimInstance Win32_OperatingSystem; "
        "$cpu = @(Get-CimInstance Win32_Processor); "
        "$disk = Get-CimInstance Win32_LogicalDisk -Filter \"DeviceID='C:'\"; "
        "$cores = ($cpu | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum; "
        "$model = if ($cpu.Count -gt 0 -and $cpu[0].Name) { ($cpu[0].Name).Trim() } else { '' }; "
        "$diskTotal = if ($disk -and $disk.Size) { [int64]$disk.Size } else { 0 }; "
        "$diskUsed = if ($disk -and $disk.Size) { [int64]$disk.Size - [int64]$disk.FreeSpace } else { 0 }; "
        "[PSCustomObject]@{"
        "hostname=$os.CSName;"
        "os=$os.Caption;"
        "uptime_s=[int]((Get-Date) - $os.LastBootUpTime).TotalSeconds;"
        "cpu_cores=[int]$cores;"
        "cpu_model=$model;"
        "disk_used_b=$diskUsed;"
        "disk_total_b=$diskTotal"
        "} | ConvertTo-Json -Compress"
    )
    res = _run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd], timeout=CMD_TIMEOUT)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"powershell exited {res.returncode}")
    data = json.loads(res.stdout.strip())
    return {
        "hostname": data.get("hostname") or socket.gethostname(),
        "os": (data.get("os") or f"Windows {platform.release()}").strip(),
        "uptime_s": max(0, int(data.get("uptime_s") or 0)),
        "cpu_pct": cpu_pct,
        "cpu_cores": int(data.get("cpu_cores") or os.cpu_count() or 0),
        "cpu_model": (data.get("cpu_model") or "").strip(),
        "ram_used_b": ram_used_b,
        "ram_total_b": ram_total_b,
        "disk_used_b": max(0, int(data.get("disk_used_b") or 0)),
        "disk_total_b": max(0, int(data.get("disk_total_b") or 0)),
    }


def _sysctl_str(key):
    res = _run(["sysctl", "-n", key], timeout=CMD_TIMEOUT)
    return res.stdout.strip() if res.returncode == 0 else ""


def _parse_vm_stat(text):
    page = MAC_PAGE_SIZE_RE.search(text)
    page_size = int(page.group(1)) if page else 4096
    used_fields = {"Pages active", "Pages wired down", "Pages occupied by compressor"}
    used_pages = 0
    for line in text.splitlines():
        key, _, value = line.partition(":")
        value = value.strip().rstrip(".")
        if key.strip() in used_fields and value.isdigit():
            used_pages += int(value)
    return used_pages * page_size


def _collect_system_macos():
    hostname = socket.gethostname()
    mac_ver = platform.mac_ver()[0]
    os_name = f"macOS {mac_ver}" if mac_ver else platform.platform()

    boottime = _sysctl_str("kern.boottime")
    m_boot = re.search(r"sec\s*=\s*(\d+)", boottime)
    uptime_s = max(0, int(time.time()) - int(m_boot.group(1))) if m_boot else 0

    cpu_model = _sysctl_str("machdep.cpu.brand_string") or _sysctl_str("hw.model")
    cores_str = _sysctl_str("hw.logicalcpu")
    cpu_cores = int(cores_str) if cores_str.isdigit() else (os.cpu_count() or 0)

    cpu_pct = 0.0
    top_res = _run(["top", "-l", "2", "-n", "0", "-s", "1"], timeout=CMD_TIMEOUT)
    if top_res.returncode == 0:
        matches = re.findall(
            r"CPU usage:\s*([0-9.]+)%\s*user,\s*([0-9.]+)%\s*sys,\s*([0-9.]+)%\s*idle",
            top_res.stdout,
        )
        # The first report covers time since boot. The second covers the sample interval.
        if len(matches) >= 2:
            idle = float(matches[1][2])
            cpu_pct = round(max(0.0, min(100.0, 100.0 - idle)), 1)

    mem_str = _sysctl_str("hw.memsize")
    ram_total_b = int(mem_str) if mem_str.isdigit() else 0
    vm_res = _run(["vm_stat"], timeout=CMD_TIMEOUT)
    ram_used_b = _parse_vm_stat(vm_res.stdout) if vm_res.returncode == 0 else 0

    disk_total_b = 0
    disk_used_b = 0
    df_res = _run(["df", "-k", os.sep], timeout=CMD_TIMEOUT)
    if df_res.returncode == 0:
        lines = df_res.stdout.strip().splitlines()
        if len(lines) >= 2:
            parts = lines[-1].split()
            if len(parts) >= 4 and parts[1].isdigit() and parts[2].isdigit():
                disk_total_b = int(parts[1]) * 1024
                disk_used_b = int(parts[2]) * 1024
    if disk_total_b == 0:
        du = shutil.disk_usage(os.sep)
        disk_total_b, disk_used_b = du.total, du.used

    return {
        "hostname": hostname,
        "os": os_name,
        "uptime_s": uptime_s,
        "cpu_pct": cpu_pct,
        "cpu_cores": cpu_cores,
        "cpu_model": cpu_model,
        "ram_used_b": ram_used_b,
        "ram_total_b": ram_total_b,
        "disk_used_b": disk_used_b,
        "disk_total_b": disk_total_b,
    }


def _linux_sys_path(*parts):
    return os.path.join(os.sep, *parts)


def _parse_proc_stat(line):
    parts = line.split()
    if len(parts) < 5 or parts[0] != "cpu":
        raise ValueError("missing aggregate CPU times")
    # Guest and guest_nice are already included in user and nice.
    values = [int(value) for value in parts[1:9]]
    return sum(values), sum(values[3:5])


def _read_proc_stat():
    with open(_linux_sys_path("proc", "stat"), "r", encoding="utf-8") as f:
        return _parse_proc_stat(f.readline())


def _collect_system_linux():
    hostname = socket.gethostname()
    os_name = f"Linux {platform.release()}"
    try:
        with open(_linux_sys_path("etc", "os-release"), "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("PRETTY_NAME="):
                    os_name = line.split("=", 1)[1].strip().strip('"')
                    break
    except OSError:
        pass

    uptime_s = 0
    try:
        with open(_linux_sys_path("proc", "uptime"), "r", encoding="utf-8") as f:
            uptime_s = int(float(f.read().split()[0]))
    except (OSError, ValueError, IndexError):
        pass

    cpu_model = ""
    cpu_cores = os.cpu_count() or 0
    try:
        core_count = 0
        with open(_linux_sys_path("proc", "cpuinfo"), "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("processor"):
                    core_count += 1
                elif not cpu_model and (
                    line.startswith("model name")
                    or line.startswith("Hardware")
                    or line.startswith("Processor")
                ):
                    if ":" in line:
                        cpu_model = line.split(":", 1)[1].strip()
        if core_count > 0:
            cpu_cores = core_count
    except OSError:
        pass

    cpu_pct = 0.0
    try:
        cpu_pct = _sample_cpu_percent(_read_proc_stat)
    except (OSError, ValueError):
        pass

    ram_total_b = 0
    ram_used_b = 0
    try:
        meminfo = {}
        with open(_linux_sys_path("proc", "meminfo"), "r", encoding="utf-8") as f:
            for line in f:
                if ":" in line:
                    k, v = line.split(":", 1)
                    fields = v.split()
                    if fields and fields[0].isdigit():
                        meminfo[k] = int(fields[0]) * 1024
        ram_total_b = meminfo.get("MemTotal", 0)
        available = meminfo.get("MemAvailable")
        if available is None:
            available = sum(meminfo.get(key, 0) for key in ("MemFree", "Buffers", "Cached"))
        ram_used_b = _used_memory(ram_total_b, available)
    except (OSError, ValueError):
        pass

    disk_total_b = 0
    disk_used_b = 0
    try:
        df_res = _run(["df", "-B1", os.sep], timeout=CMD_TIMEOUT)
        if df_res.returncode == 0:
            lines = df_res.stdout.strip().splitlines()
            if len(lines) >= 2:
                parts = lines[-1].split()
                if len(parts) >= 4 and parts[1].isdigit() and parts[2].isdigit():
                    disk_total_b = int(parts[1])
                    disk_used_b = int(parts[2])
    except Exception:
        pass
    if disk_total_b == 0:
        du = shutil.disk_usage(os.sep)
        disk_total_b, disk_used_b = du.total, du.used

    return {
        "hostname": hostname,
        "os": os_name,
        "uptime_s": uptime_s,
        "cpu_pct": cpu_pct,
        "cpu_cores": cpu_cores,
        "cpu_model": cpu_model,
        "ram_used_b": ram_used_b,
        "ram_total_b": ram_total_b,
        "disk_used_b": disk_used_b,
        "disk_total_b": disk_total_b,
    }


def collect_system(errors):
    try:
        if IS_WINDOWS:
            system = _collect_system_windows()
        elif IS_MACOS:
            system = _collect_system_macos()
        else:
            system = _collect_system_linux()
        system["username"] = (
            os.environ.get("USERNAME") if IS_WINDOWS
            else os.environ.get("LOGNAME") or os.environ.get("USER")
        )
        return system
    except Exception as exc:
        errors.append(_short_err("system", exc))
        return None


# ---------------------------------------------------------------------------
# Tailscale
# ---------------------------------------------------------------------------

def _find_tailscale():
    path = shutil.which("tailscale")
    if path:
        return path
    if IS_WINDOWS:
        prog_files = os.environ.get("ProgramFiles") or os.path.join(
            os.environ.get("SystemDrive", "C:") + os.sep, "Program Files"
        )
        candidate = os.path.join(prog_files, "Tailscale", "tailscale.exe")
        if os.path.isfile(candidate):
            return candidate
    if sys.platform == "darwin":
        candidate = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
        if os.path.isfile(candidate):
            # Without a TERM (e.g. launched from Herdr.app) the bundle binary
            # tries to start the GUI instead of acting as the CLI.
            os.environ["TAILSCALE_BE_CLI"] = "1"
            return candidate
    return None


def _short_ts_name(node):
    dns = (node.get("DNSName") or "").rstrip(".")
    if dns:
        return dns.split(".", 1)[0]
    return node.get("HostName") or ""


def _ping_peer(ts_bin, ip):
    try:
        res = _run([ts_bin, "ping", "-c", "1", "--timeout", "2s", ip], timeout=CMD_TIMEOUT)
        output = (res.stdout or "") + "\n" + (res.stderr or "")
        m = TS_PING_RE.search(output)
        if not m:
            return None
        val = float(m.group(1))
        unit = m.group(2)
        if unit == "s":
            return round(val * 1000.0, 1)
        if unit in ("us", "µs"):
            return round(val / 1000.0, 1)
        return round(val, 1)
    except Exception:
        return None


def _serve_port(value):
    if isinstance(value, str) and len(value) <= 5 and value.isascii() and value.isdigit():
        port = int(value)
        if 0 < port <= 65535:
            return port
    return None


def _serve_target(value, proxy=False):
    if not isinstance(value, str) or len(value) > 2048:
        return ""
    try:
        uri = urlsplit(value if proxy else "//" + value)
        if proxy and uri.scheme not in ("http", "https", "https+insecure"):
            return ""
        port = uri.port if uri.port is not None else {"http": 80, "https": 443, "https+insecure": 443}.get(uri.scheme)
        host = uri.hostname
        if not host or not port or uri.username is not None:
            return ""
        if ":" in host:
            host = f"[{ipaddress.IPv6Address(host)}]" if "%" not in host else ""
        elif not re.fullmatch(r"[a-z0-9.-]{1,253}", host, re.ASCII):
            return ""
        return f"{host}:{port}" if host else ""
    except ValueError:
        return ""


def _serve_funnel_ports(serve_raw):
    allowed = serve_raw.get("AllowFunnel")
    if not isinstance(allowed, dict):
        return set()
    return {port for endpoint, flag in allowed.items() if flag is True and isinstance(endpoint, str) and ":" in endpoint
            for port in [_serve_port(endpoint.rsplit(":", 1)[-1])] if port is not None}


def _parse_serve_status(serve_raw):
    entries = []
    if not isinstance(serve_raw, dict):
        return entries

    web_map = serve_raw.get("Web") or {}
    web_targets_by_port = {}
    for host_port, web_cfg in web_map.items() if isinstance(web_map, dict) else ():
        if ":" not in host_port or not isinstance(web_cfg, dict):
            continue
        port = _serve_port(host_port.rsplit(":", 1)[-1])
        if port is None:
            continue
        handlers = web_cfg.get("Handlers")
        targets = web_targets_by_port.setdefault(port, set())
        if isinstance(handlers, dict):
            targets.update(_serve_target(handler.get("Proxy"), proxy=True)
                           for handler in handlers.values() if isinstance(handler, dict))

    tcp_map = serve_raw.get("TCP") or {}
    for port_str, tcp_cfg in tcp_map.items() if isinstance(tcp_map, dict) else ():
        port = _serve_port(port_str)
        if port is None or not isinstance(tcp_cfg, dict):
            continue
        if "TCPForward" in tcp_cfg:
            entries.append({"port": port, "proto": "tcp", "target": _serve_target(tcp_cfg["TCPForward"])})
        elif tcp_cfg.get("HTTPS") is True or tcp_cfg.get("HTTP") is True:
            web_targets_by_port.setdefault(port, set())

    for port, targets in web_targets_by_port.items():
        cfg = tcp_map.get(str(port)) if isinstance(tcp_map, dict) else None
        proto = "http" if isinstance(cfg, dict) and cfg.get("HTTP") is True else "https"
        entries.extend({"port": port, "proto": proto, "target": target} for target in sorted(targets or {""}))

    return entries


def _collect_serve(ts_bin, errors):
    try:
        res = _run([ts_bin, "serve", "status", "--json"], timeout=CMD_TIMEOUT)
        if res.returncode != 0:
            errors.append(f"tailscale serve: exited {res.returncode}")
        elif res.stdout.strip():
            data = json.loads(res.stdout)
            if isinstance(data, dict):
                return _parse_serve_status(data), sorted(_serve_funnel_ports(data))
    except Exception as exc:
        errors.append(_short_err("tailscale serve", exc))
    return [], []


def collect_tailscale(errors):
    ts_bin = _find_tailscale()
    if not ts_bin:
        errors.append("tailscale: command not found")
        return None
    try:
        res = _run([ts_bin, "status", "--json"], timeout=CMD_TIMEOUT)
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or f"status exited {res.returncode}")
        status = json.loads(res.stdout)
    except Exception as exc:
        errors.append(_short_err("tailscale", exc))
        return None

    cur_tn = status.get("CurrentTailnet") or {}
    tailnet = (
        cur_tn.get("MagicDNSSuffix")
        or status.get("MagicDNSSuffix")
        or cur_tn.get("Name")
        or ""
    )

    self_raw = status.get("Self") or {}
    self_ips = self_raw.get("TailscaleIPs") or []
    self_info = {
        "name": _short_ts_name(self_raw),
        "ip": self_ips[0] if self_ips else "",
        "os": self_raw.get("OS") or "",
    }

    peers = []
    online_ips = []
    for p in (status.get("Peer") or {}).values():
        if not isinstance(p, dict):
            continue
        if p.get("HostName") == "funnel-ingress-node" or (
            not p.get("DNSName") and not p.get("OS")
        ):
            continue
        ips = p.get("TailscaleIPs") or []
        ip = ips[0] if ips else ""
        online = bool(p.get("Online"))
        raw_seen = p.get("LastSeen") or ""
        last_seen = None
        if not online and raw_seen and not raw_seen.startswith("0001-01-01"):
            last_seen = raw_seen
        peer_obj = {
            "name": _short_ts_name(p),
            "ip": ip,
            "os": p.get("OS") or "",
            "online": online,
            "last_seen": last_seen,
            "ping_ms": None,
        }
        peers.append(peer_obj)
        if online and ip:
            online_ips.append((peer_obj, ip))

    if online_ips:
        deadline = time.monotonic() + 4.8
        with ThreadPoolExecutor(max_workers=min(8, len(online_ips))) as pool:
            future_map = {pool.submit(_ping_peer, ts_bin, ip): peer for peer, ip in online_ips}
            try:
                for fut in as_completed(future_map, timeout=max(0.2, deadline - time.monotonic())):
                    peer = future_map[fut]
                    try:
                        peer["ping_ms"] = fut.result(timeout=0)
                    except Exception:
                        pass
            except TimeoutError:
                pass

    peers.sort(key=lambda x: (not x["online"], x["name"].lower()))

    serve_entries, funnel_ports = _collect_serve(ts_bin, errors)

    return {
        "tailnet": tailnet,
        "self": self_info,
        "peers": peers,
        "serve": serve_entries,
        "funnel_ports": funnel_ports,
        "_self_ips": self_ips,
    }


# ---------------------------------------------------------------------------
# Ports
# ---------------------------------------------------------------------------

def _extract_target_port(target):
    if not target:
        return None
    m = re.search(r":(\d+)(?:/|$)", str(target).strip())
    return int(m.group(1)) if m else None


def _is_tailscale_ip(addr, known_ips):
    if addr in known_ips:
        return True
    clean = addr.split("%", 1)[0].strip("[]")
    try:
        ip_obj = ipaddress.ip_address(clean)
    except ValueError:
        return False
    if ip_obj.version == 4:
        return ip_obj in TAILSCALE_V4_NET
    return ip_obj in TAILSCALE_V6_NET


def _classify_port_access(port, addr, funnel_ports, serve_ports, ts_ips):
    if port in funnel_ports:
        return "public"
    if port in serve_ports:
        return "tailnet"
    clean = addr.split("%", 1)[0].strip("[]")
    if clean in ("0.0.0.0", "::", "*"):
        return "tailnet"
    if _is_tailscale_ip(clean, ts_ips):
        return "tailnet"
    if clean in ("127.0.0.1", "::1", "localhost") or clean.startswith("127."):
        return "local"
    return "tailnet"


def _normalize_addr(addr):
    clean = addr.strip()
    if clean.startswith("[") and clean.endswith("]"):
        clean = clean[1:-1]
    if clean.lower().startswith("::ffff:"):
        clean = clean[7:]
    if "%" in clean:
        clean = clean.split("%", 1)[0]
    return clean


def _collect_ports_windows():
    ps_cmd = (
        "$procs = @{}; "
        "Get-Process | ForEach-Object { $procs[$_.Id] = $_.ProcessName }; "
        "@(Get-NetTCPConnection -State Listen | ForEach-Object { "
        "[PSCustomObject]@{ "
        "port = [int]$_.LocalPort; "
        "addr = $_.LocalAddress; "
        "pid = [int]$_.OwningProcess; "
        "process = [string]$procs[[int]$_.OwningProcess] "
        "} }) | ConvertTo-Json -Compress"
    )
    res = _run(["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd], timeout=CMD_TIMEOUT)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"powershell exited {res.returncode}")
    raw_text = res.stdout.strip()
    if not raw_text:
        return []
    parsed = json.loads(raw_text)
    if isinstance(parsed, dict):
        parsed = [parsed]
    rows = []
    for item in parsed:
        proc = (item.get("process") or "").strip()
        proc_base = proc.lower()
        if proc_base.endswith(".exe"):
            proc_base = proc_base[:-4]
        if proc_base in WIN_SKIP_PROCS:
            continue
        rows.append(
            {
                "port": int(item.get("port") or 0),
                "addr": _normalize_addr(item.get("addr") or ""),
                "pid": int(item.get("pid") or 0),
                "process": proc,
                "cwd": None,
            }
        )
    return rows


def _collect_ports_macos():
    res = _run(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN"], timeout=CMD_TIMEOUT)
    if res.returncode != 0 and not res.stdout.strip():
        raise RuntimeError(res.stderr.strip() or f"lsof exited {res.returncode}")
    rows = []
    pids = set()
    escaped_space = chr(92) + "x20"
    for line in res.stdout.splitlines():
        m = LSOF_LISTEN_RE.match(line.strip())
        if not m:
            continue
        proc, pid_s, ip_ver, name_col = m.groups()
        proc = proc.replace(escaped_space, " ")
        if ":" not in name_col:
            continue
        addr_part, port_part = name_col.rsplit(":", 1)
        if not port_part.isdigit():
            continue
        if addr_part == "*":
            addr_part = "::" if ip_ver == "IPv6" else "0.0.0.0"
        pid = int(pid_s)
        pids.add(pid)
        rows.append(
            {
                "port": int(port_part),
                "addr": _normalize_addr(addr_part),
                "pid": pid,
                "process": proc,
                "cwd": None,
            }
        )

    if pids:
        try:
            pid_arg = ",".join(str(p) for p in sorted(pids))
            cwd_res = _run(["lsof", "-nP", "-a", "-p", pid_arg, "-d", "cwd", "-Fn"], timeout=CMD_TIMEOUT)
            if cwd_res.returncode == 0:
                cwd_map = {}
                cur_pid = None
                for line in cwd_res.stdout.splitlines():
                    if line.startswith("p") and line[1:].isdigit():
                        cur_pid = int(line[1:])
                    elif line.startswith("n") and cur_pid is not None:
                        cwd_map[cur_pid] = line[1:]
                for row in rows:
                    if row["pid"] in cwd_map:
                        row["cwd"] = cwd_map[row["pid"]]
        except Exception:
            pass
    return rows


def _collect_ports_linux():
    res = _run(["ss", "-ltnpH"], timeout=CMD_TIMEOUT)
    if res.returncode != 0:
        res = _run(["ss", "-ltnp"], timeout=CMD_TIMEOUT)
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or f"ss exited {res.returncode}")
    rows = []
    for line in res.stdout.splitlines():
        line = line.strip()
        if not line or line.startswith("State"):
            continue
        parts = line.split()
        if len(parts) < 4 or parts[0] != "LISTEN":
            continue
        local_ep = parts[3]
        if ":" not in local_ep:
            continue
        addr_part, port_part = local_ep.rsplit(":", 1)
        if not port_part.isdigit():
            continue
        addr = _normalize_addr(addr_part)
        if addr == "*":
            addr = "0.0.0.0"
        proc = ""
        pid = 0
        m_proc = SS_PROC_RE.search(line)
        if m_proc:
            proc = m_proc.group(1)
            pid = int(m_proc.group(2))
        cwd = None
        if pid > 0:
            try:
                cwd = os.readlink(_linux_sys_path("proc", str(pid), "cwd"))
            except OSError:
                cwd = None
        rows.append(
            {
                "port": int(port_part),
                "addr": addr,
                "pid": pid,
                "process": proc,
                "cwd": cwd,
            }
        )
    return rows


def collect_ports(tailscale_data, errors):
    try:
        if IS_WINDOWS:
            raw_rows = _collect_ports_windows()
        elif IS_MACOS:
            raw_rows = _collect_ports_macos()
        else:
            raw_rows = _collect_ports_linux()
    except Exception as exc:
        errors.append(_short_err("ports", exc))
        return None

    funnel_ports = set()
    serve_ports = set()
    ts_ips = set()
    if isinstance(tailscale_data, dict):
        public_ports = set(tailscale_data.get("funnel_ports") or [])
        for ip in tailscale_data.get("_self_ips") or []:
            ts_ips.add(_normalize_addr(ip))
        for entry in tailscale_data.get("serve") or []:
            t_port = _extract_target_port(entry.get("target"))
            if t_port is not None:
                if entry.get("port") in public_ports:
                    funnel_ports.add(t_port)
                else:
                    serve_ports.add(t_port)

    result = []
    seen = set()
    for row in raw_rows:
        port = row["port"]
        if port <= 0 or (port < 1024 and port not in ALLOWED_LOW_PORTS):
            continue
        dedupe = (port, row["addr"], row["pid"])
        if dedupe in seen:
            continue
        seen.add(dedupe)
        result.append(
            {
                "port": port,
                "addr": row["addr"],
                "pid": row["pid"],
                "process": row["process"],
                "cwd": row["cwd"],
                "access": _classify_port_access(
                    port, row["addr"], funnel_ports, serve_ports, ts_ips
                ),
            }
        )

    result.sort(key=lambda x: (x["port"], x["addr"], x["pid"]))
    return result


# ---------------------------------------------------------------------------
# Usage (incremental cache + Claude + OpenCode + Codex)
# ---------------------------------------------------------------------------

def _iter_recent_files(root_dir, suffix, cutoff_ts, budget=None):
    """Yield (path_str, size, mtime_ns) for matching files modified since cutoff_ts."""
    def scan(directory):
        try:
            _checked_path(directory, stat.S_ISDIR)
            with os.scandir(directory) as it:
                for entry in it:
                    if budget is not None:
                        budget.check()
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if _is_link(info):
                        continue
                    yield entry.path, info
        except OSError:
            return

    # Keep only the active branch open to bound memory for wide trees.
    stack = [scan(root_dir)]
    try:
        while stack:
            item = next(stack[-1], None)
            if item is None:
                stack.pop()
                continue
            path, info = item
            if stat.S_ISDIR(info.st_mode) and len(stack) < 64:
                stack.append(scan(path))
            elif stat.S_ISREG(info.st_mode) and path.endswith(suffix) and info.st_mtime >= cutoff_ts:
                yield path, info.st_size, info.st_mtime_ns
    finally:
        for entries in stack:
            entries.close()


def _compute_active_seconds(ts_bucket_pairs, budget):
    """Sum gaps <= MAX_GAP_S between consecutive messages and assign to each gap's bucket."""
    if len(ts_bucket_pairs) < 2:
        return {}
    ts_bucket_pairs.sort(key=lambda x: x[0])
    active_by_bucket = {}
    prev_ts = ts_bucket_pairs[0][0]
    for ts, bucket in ts_bucket_pairs[1:]:
        budget.check()
        gap = ts - prev_ts
        if 0 < gap <= MAX_GAP_S and bucket is not None:
            active_by_bucket[bucket] = active_by_bucket.get(bucket, 0.0) + gap
        prev_ts = ts
    return active_by_bucket


def _parse_claude_file(path_str, cutoff_date, budget):
    """Stream one Claude Code jsonl file line by line and return per-bucket aggregates."""
    deduped = {}
    all_timestamps = []
    last_bucket = None
    line_idx = 0

    for line in budget.log_lines(path_str):
        line_idx += 1
        if '"assistant"' not in line and '"user"' not in line:
            continue

        if '"assistant"' not in line:
            if len(line) > 16384:
                m_ts = TIMESTAMP_RE.search(line[:512]) or TIMESTAMP_RE.search(line[-512:])
                if m_ts:
                    ep, _ = _parse_iso_to_epoch(m_ts.group(1))
                    if ep is not None:
                        all_timestamps.append((ep, last_bucket))
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if obj.get("type") == "user":
                ep, _ = _parse_iso_to_epoch(obj.get("timestamp"))
                if ep is not None:
                    all_timestamps.append((ep, last_bucket))
            continue

        try:
            obj = json.loads(line)
        except ValueError:
            continue

        etype = obj.get("type")
        if etype == "user":
            ep, _ = _parse_iso_to_epoch(obj.get("timestamp"))
            if ep is not None:
                all_timestamps.append((ep, last_bucket))
            continue

        if etype != "assistant":
            continue

        ep, date_str = _parse_iso_to_epoch(obj.get("timestamp"))
        msg = obj.get("message")
        if not isinstance(msg, dict):
            if ep is not None:
                all_timestamps.append((ep, last_bucket))
            continue

        model = msg.get("model") or ""
        usage = msg.get("usage")
        project = _project_from_cwd(obj.get("cwd"))
        if date_str and model and model != "<synthetic>":
            last_bucket = (date_str, model, project)

        if ep is not None:
            all_timestamps.append((ep, last_bucket))

        if not isinstance(usage, dict) or not date_str or model == "<synthetic>":
            continue

        inp = int(usage.get("input_tokens") or 0)
        out = int(usage.get("output_tokens") or 0)
        c_read = int(usage.get("cache_read_input_tokens") or 0)
        c_write = int(usage.get("cache_creation_input_tokens") or 0)
        if inp == 0 and out == 0 and c_read == 0 and c_write == 0:
            continue

        msg_id = msg.get("id") or ""
        req_id = obj.get("requestId") or ""
        d_key = (msg_id, req_id) if (msg_id or req_id) else ("_line", line_idx)
        deduped[d_key] = (date_str, model, project, inp, out, c_read, c_write)

    if not deduped:
        return []

    buckets = {}
    date_primary = {}
    for date_str, model, project, inp, out, c_read, c_write in deduped.values():
        budget.check()
        if date_str < cutoff_date:
            continue
        bkey = (date_str, model, project)
        rec = buckets.get(bkey)
        if rec is None:
            # Older OpenCode Go workers ran through the Claude Code CLI. Their
            # transcripts are stored like Claude sessions, so classify DeepSeek
            # models as OpenCode instead of inflating Claude totals.
            provider_name = "opencode" if model.strip().lower().startswith("deepseek") else "claude"
            rec = {
                "date": date_str,
                "provider": provider_name,
                "model": model,
                "input": 0,
                "output": 0,
                "cache_read": 0,
                "cache_write": 0,
                "sessions": 0,
                "active_s": 0,
                "project": project,
            }
            buckets[bkey] = rec
        rec["input"] += inp
        rec["output"] += out
        rec["cache_read"] += c_read
        rec["cache_write"] += c_write
        tot = inp + out + c_read + c_write
        if date_str not in date_primary or tot > date_primary[date_str][0]:
            date_primary[date_str] = (tot, bkey)

    if not buckets:
        return []

    for _, (_, primary_bkey) in date_primary.items():
        buckets[primary_bkey]["sessions"] += 1

    active_map = _compute_active_seconds(all_timestamps, budget)
    for bkey, secs in active_map.items():
        if bkey in buckets:
            buckets[bkey]["active_s"] += int(round(secs))
        elif bkey[0] in date_primary:
            buckets[date_primary[bkey[0]][1]]["active_s"] += int(round(secs))

    return list(buckets.values())


def _parse_codex_file(path_str, cutoff_date, budget):
    """Stream one Codex session jsonl file and extract token_count events."""
    project = ""
    current_model = ""
    prev_total = None
    seen_totals = set()
    all_timestamps = []
    records = []
    last_bucket = None

    for line in budget.log_lines(path_str):
        if not line.strip():
            continue
        try:
            obj = json.loads(line)
        except ValueError:
            continue

        etype = obj.get("type")
        payload = obj.get("payload") if isinstance(obj.get("payload"), dict) else obj
        ep, date_str = _parse_any_ts(obj.get("timestamp") or payload.get("timestamp"))

        if etype in ("session_meta", "turn_context"):
            if payload.get("cwd"):
                project = _project_from_cwd(payload.get("cwd"))
            if payload.get("model"):
                current_model = str(payload.get("model"))
            continue

        is_token_event = (
            (etype == "event_msg" and payload.get("type") == "token_count")
            or etype == "token_count"
        )
        if not is_token_event:
            if ep is not None and etype in ("event_msg", "response_item"):
                all_timestamps.append((ep, last_bucket))
            continue

        info = payload.get("info") if isinstance(payload.get("info"), dict) else payload
        if not isinstance(info, dict):
            continue

        model = str(
            info.get("model")
            or payload.get("model")
            or current_model
            or "codex"
        )

        total_u = info.get("total_token_usage")
        last_u = info.get("last_token_usage")

        if isinstance(total_u, dict):
            sig = (
                int(total_u.get("input_tokens") or 0),
                int(total_u.get("output_tokens") or 0),
                int(total_u.get("cached_input_tokens") or 0),
            )
            if sig in seen_totals:
                continue
            seen_totals.add(sig)
        else:
            sig = None

        if isinstance(last_u, dict):
            inp = int(last_u.get("input_tokens") or 0)
            out = int(last_u.get("output_tokens") or 0)
            c_read = int(last_u.get("cached_input_tokens") or 0)
        elif sig is not None:
            if prev_total is None:
                inp, out, c_read = sig
            else:
                inp = max(0, sig[0] - prev_total[0])
                out = max(0, sig[1] - prev_total[1])
                c_read = max(0, sig[2] - prev_total[2])
        else:
            inp = int(info.get("input_tokens") or 0)
            out = int(info.get("output_tokens") or 0)
            c_read = int(info.get("cached_input_tokens") or 0)

        if sig is not None:
            prev_total = sig

        if not date_str:
            continue
        last_bucket = (date_str, model, project)
        if ep is not None:
            all_timestamps.append((ep, last_bucket))
        if inp == 0 and out == 0 and c_read == 0:
            continue
        records.append((date_str, model, project, inp, out, c_read, 0))

    if not records:
        return []

    buckets = {}
    date_primary = {}
    for date_str, model, proj, inp, out, c_read, c_write in records:
        budget.check()
        if date_str < cutoff_date:
            continue
        bkey = (date_str, model, proj)
        rec = buckets.get(bkey)
        if rec is None:
            rec = {
                "date": date_str,
                "provider": "codex",
                "model": model,
                "input": 0,
                "output": 0,
                "cache_read": 0,
                "cache_write": 0,
                "sessions": 0,
                "active_s": 0,
                "project": proj,
            }
            buckets[bkey] = rec
        rec["input"] += inp
        rec["output"] += out
        rec["cache_read"] += c_read
        rec["cache_write"] += c_write
        tot = inp + out + c_read + c_write
        if date_str not in date_primary or tot > date_primary[date_str][0]:
            date_primary[date_str] = (tot, bkey)

    if not buckets:
        return []

    for _, (_, primary_bkey) in date_primary.items():
        buckets[primary_bkey]["sessions"] += 1

    active_map = _compute_active_seconds(all_timestamps, budget)
    for bkey, secs in active_map.items():
        if bkey in buckets:
            buckets[bkey]["active_s"] += int(round(secs))
        elif bkey[0] in date_primary:
            buckets[date_primary[bkey[0]][1]]["active_s"] += int(round(secs))

    return list(buckets.values())


def _first_present(mapping, keys):
    for k in keys:
        if k in mapping and mapping[k] is not None:
            return mapping[k]
    return None


def _sqlite_file_info(path):
    info = _checked_path(path, stat.S_ISREG)
    sidecars = {}
    for suffix in ("-wal", "-shm", "-journal"):
        try:
            sidecars[suffix] = _checked_path(path.with_name(path.name + suffix), stat.S_ISREG)
        except FileNotFoundError:
            continue
    return info, sidecars.get("-wal")


def _sqlite_projection(columns):
    # Column names originate from the explicit schema allowlists below.
    terms = []
    oversized = []
    for column in columns:
        name = f'"{column}"'
        check = f"length(CAST({name} AS BLOB)) > {MAX_LOG_LINE_BYTES}"
        terms.append(f"CASE WHEN {check} THEN NULL ELSE {name} END AS {name}")
        oversized.append(f"COALESCE({check}, 0)")
    terms.append(f'({" OR ".join(oversized)}) AS "_oversized"')
    return ", ".join(terms)


def _cached_usage_file(cache, key, stamp, budget, read):
    cached = cache.get(key)
    if isinstance(cached, dict) and cached.get("stamp") == stamp and isinstance(cached.get("rows"), list):
        budget.skipped += cached.get("skipped", 0)
        return cached["rows"]

    cache.pop(key, None)
    budget.check()
    before = budget.skipped
    try:
        rows = read()
        budget.check()
    except Exception:
        budget.skipped = before
        raise
    if rows is None:
        budget.skipped = before
        return []
    cache[key] = {"stamp": stamp, "rows": rows, "skipped": budget.skipped - before}
    return rows


def _sqlite_stamp(info, wal):
    return [info.st_size, info.st_mtime_ns, wal.st_size if wal else 0, wal.st_mtime_ns if wal else 0]


def _collect_opencode_rows(db_path, cache, cutoff_ts, cutoff_date, errors, notes):
    budget = _ScanBudget("opencode", notes)
    try:
        st_db, st_wal = _sqlite_file_info(db_path)
    except OSError:
        return []

    try:
        rows = _cached_usage_file(cache, _cache_key("sqlite", db_path), _sqlite_stamp(st_db, st_wal), budget,
                                  lambda: _read_opencode_db(db_path, cutoff_ts, cutoff_date, budget, errors))
    except _ScanExpired:
        budget.report(1, "SQLite record")
        return []
    budget.report(0, "SQLite record")
    return [r for r in rows if r.get("date", "") >= cutoff_date]


def _read_opencode_db(db_path, cutoff_ts, cutoff_date, budget, errors):
    """Inspect a read-only OpenCode SQLite snapshot and extract per-message token usage."""

    uri = db_path.as_uri() + "?mode=ro"
    conn = None
    session_timestamps = {}
    msg_records = []
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=min(2.0, max(0, budget.deadline - time.monotonic())))
        conn.set_progress_handler(budget.expired, 1000)
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()
        cur.execute("BEGIN")

        cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
        tables = {row["name"] for row in budget.sqlite_rows(cur)}

        msg_table = next((t for t in ("message", "messages", "session_message") if t in tables), None)
        if not msg_table:
            errors.append("opencode: unknown message table")
            return None

        cur.execute(f'PRAGMA table_info("{msg_table}")')
        msg_cols = [row["name"] for row in budget.sqlite_rows(cur)]

        sess_table = next((t for t in ("session", "sessions", "session_v2") if t in tables), None)
        project_paths = {}
        for pt in ("project", "projects", "project_directory", "worktree", "workspace"):
            if pt not in tables:
                continue
            cur.execute(f'PRAGMA table_info("{pt}")')
            p_cols = [r["name"] for r in budget.sqlite_rows(cur)]
            p_id_col = next((c for c in ("project_id", "id", "worktree_id") if c in p_cols), None)
            p_path_col = next(
                (c for c in ("worktree", "path", "directory", "root", "name") if c in p_cols),
                None,
            )
            if p_id_col and p_path_col:
                projection = _sqlite_projection((p_id_col, p_path_col))
                cur.execute(f'SELECT {projection} FROM "{pt}"')
                for r in budget.sqlite_rows(cur):
                    if r["_oversized"]:
                        budget.skipped += 1
                        continue
                    if r[0] and r[1] and str(r[0]) not in project_paths:
                        project_paths[str(r[0])] = str(r[1])

        session_dirs = {}
        if sess_table:
            cur.execute(f'PRAGMA table_info("{sess_table}")')
            s_cols = [r["name"] for r in budget.sqlite_rows(cur)]
            s_id_col = next((c for c in ("id", "session_id") if c in s_cols), None)
            s_dir_col = next(
                (c for c in ("directory", "cwd", "path", "worktree") if c in s_cols),
                None,
            )
            s_proj_col = next((c for c in ("project_id", "project", "worktree_id") if c in s_cols), None)
            s_data_col = next((c for c in ("data", "metadata", "info", "payload") if c in s_cols), None)
            if s_id_col:
                sel_cols = [s_id_col]
                for c in (s_dir_col, s_proj_col, s_data_col):
                    if c and c not in sel_cols:
                        sel_cols.append(c)
                projection = _sqlite_projection(sel_cols)
                cur.execute(f'SELECT {projection} FROM "{sess_table}"')
                for r in budget.sqlite_rows(cur):
                    if r["_oversized"]:
                        budget.skipped += 1
                        continue
                    d = dict(r)
                    sid = str(d[s_id_col])
                    s_dir = d.get(s_dir_col) if s_dir_col else None
                    if not s_dir and s_data_col and isinstance(d.get(s_data_col), str):
                        try:
                            s_json = json.loads(d[s_data_col])
                            if isinstance(s_json, dict):
                                s_dir = _first_present(s_json, ("directory", "cwd", "path", "worktree"))
                        except ValueError:
                            pass
                    if not s_dir and s_proj_col and d.get(s_proj_col):
                        s_dir = project_paths.get(str(d[s_proj_col]))
                    if s_dir:
                        session_dirs[sid] = str(s_dir)

        json_col = next(
            (c for c in ("data", "metadata", "info", "json", "payload", "body", "content") if c in msg_cols),
            None,
        )
        ts_col = next(
            (c for c in ("time_created", "created_at", "timestamp", "time_updated", "updated_at") if c in msg_cols),
            None,
        )
        sess_col = next((c for c in ("session_id", "session") if c in msg_cols), None)

        has_direct_tokens = any(
            c in msg_cols for c in ("tokens_input", "input_tokens", "tokens")
        )
        if not json_col and not has_direct_tokens:
            errors.append("opencode: unknown message columns")
            return None

        where_clause = ""
        params = ()
        if ts_col:
            cur.execute(f'SELECT CASE WHEN typeof("{ts_col}") IN (\'integer\', \'real\') '
                        f'THEN "{ts_col}" END FROM "{msg_table}" WHERE "{ts_col}" IS NOT NULL LIMIT 1')
            sample = cur.fetchone()
            if sample is not None:
                sv = sample[0]
                if isinstance(sv, (int, float)):
                    cutoff_val = int(cutoff_ts * 1000) if sv > 1e12 else int(cutoff_ts)
                    where_clause = f'WHERE "{ts_col}" >= ?'
                    params = (cutoff_val,)

        allowed = (json_col, ts_col, sess_col, "role", "model_id", "model", "cwd", "directory", "path", "tokens",
                   "tokens_input", "input_tokens", "tokens_output", "output_tokens", "tokens_cache_read",
                   "cache_read_input_tokens", "tokens_cache_write", "cache_creation_input_tokens")
        projection = _sqlite_projection(dict.fromkeys(c for c in allowed if c in msg_cols))
        cur.execute(f'SELECT {projection} FROM "{msg_table}" {where_clause}', params)

        recognized_any = False

        for row in budget.sqlite_rows(cur):
            if row["_oversized"]:
                budget.skipped += 1
                continue
            d = dict(row)
            payload = {}
            if json_col and isinstance(d.get(json_col), str):
                try:
                    parsed = json.loads(d[json_col])
                    if isinstance(parsed, dict):
                        payload = parsed
                        recognized_any = True
                except ValueError:
                    pass

            role = d.get("role") or payload.get("role") or ""
            sid = str(d.get(sess_col) or payload.get("sessionID") or payload.get("session_id") or "")

            raw_ts = d.get(ts_col) if ts_col else None
            if raw_ts is None:
                t_obj = payload.get("time")
                if isinstance(t_obj, dict):
                    raw_ts = _first_present(t_obj, ("created", "completed", "updated"))
                else:
                    raw_ts = _first_present(payload, ("time_created", "createdAt", "timestamp"))
            ep, date_str = _parse_any_ts(raw_ts)
            if ep is not None and ep < cutoff_ts:
                continue

            model_raw = _first_present(d, ("model_id", "model")) or _first_present(
                payload, ("modelID", "model_id", "model")
            )
            if isinstance(model_raw, dict):
                model = str(_first_present(model_raw, ("modelID", "model_id", "id", "name")) or "")
            else:
                model = str(model_raw or "")

            path_obj = payload.get("path") if isinstance(payload.get("path"), dict) else {}
            cwd = (
                _first_present(path_obj, ("cwd", "root"))
                or _first_present(d, ("cwd", "directory", "path"))
                or session_dirs.get(sid, "")
            )
            project = _project_from_cwd(cwd)

            if ep is not None and sid:
                b_hint = (date_str, model, project) if (date_str and model) else None
                session_timestamps.setdefault(sid, []).append((ep, b_hint))

            tokens = payload.get("tokens") if isinstance(payload.get("tokens"), dict) else None
            if tokens is None and isinstance(d.get("tokens"), str):
                try:
                    t_parsed = json.loads(d["tokens"])
                    if isinstance(t_parsed, dict):
                        tokens = t_parsed
                except ValueError:
                    pass
            if tokens is None and isinstance(payload.get("usage"), dict):
                tokens = payload["usage"]

            if tokens is not None:
                recognized_any = True
                inp = int(_first_present(tokens, ("input", "input_tokens")) or 0)
                out = int(_first_present(tokens, ("output", "output_tokens")) or 0)
                cache_obj = tokens.get("cache") if isinstance(tokens.get("cache"), dict) else {}
                c_read = int(
                    _first_present(cache_obj, ("read", "cache_read"))
                    or _first_present(tokens, ("cache_read", "cache_read_input_tokens"))
                    or 0
                )
                c_write = int(
                    _first_present(cache_obj, ("write", "cache_write"))
                    or _first_present(tokens, ("cache_write", "cache_creation_input_tokens"))
                    or 0
                )
            elif has_direct_tokens:
                recognized_any = True
                inp = int(_first_present(d, ("tokens_input", "input_tokens")) or 0)
                out = int(_first_present(d, ("tokens_output", "output_tokens")) or 0)
                c_read = int(_first_present(d, ("tokens_cache_read", "cache_read_input_tokens")) or 0)
                c_write = int(_first_present(d, ("tokens_cache_write", "cache_creation_input_tokens")) or 0)
            else:
                continue

            if role and role != "assistant":
                continue
            if not date_str or not model:
                continue
            if inp == 0 and out == 0 and c_read == 0 and c_write == 0:
                continue

            msg_records.append((sid, date_str, model, project, inp, out, c_read, c_write))

        if not recognized_any and not msg_records and not budget.skipped:
            cur.execute(f'SELECT 1 FROM "{msg_table}" LIMIT 1')
            if cur.fetchone() is not None:
                errors.append("opencode: unknown schema (could not extract token fields)")
                return None

    except sqlite3.Error as exc:
        budget.check()
        errors.append(_short_err("opencode", exc))
        return None
    finally:
        if conn is not None:
            try:
                conn.close()
            except sqlite3.Error:
                pass

    buckets = {}
    session_date_primary = {}
    for sid, date_str, model, project, inp, out, c_read, c_write in msg_records:
        budget.check()
        if date_str < cutoff_date:
            continue
        bkey = (date_str, model, project)
        rec = buckets.get(bkey)
        if rec is None:
            rec = {
                "date": date_str,
                "provider": "opencode",
                "model": model,
                "input": 0,
                "output": 0,
                "cache_read": 0,
                "cache_write": 0,
                "sessions": 0,
                "active_s": 0,
                "project": project,
            }
            buckets[bkey] = rec
        rec["input"] += inp
        rec["output"] += out
        rec["cache_read"] += c_read
        rec["cache_write"] += c_write
        tot = inp + out + c_read + c_write
        sd_key = (sid or "_anon", date_str)
        if sd_key not in session_date_primary or tot > session_date_primary[sd_key][0]:
            session_date_primary[sd_key] = (tot, bkey)

    for _, (_, primary_bkey) in session_date_primary.items():
        buckets[primary_bkey]["sessions"] += 1

    for sid, pairs in session_timestamps.items():
        pairs.sort(key=lambda x: x[0])
        resolved = []
        last_b = None
        for ep, b in pairs:
            budget.check()
            if b is not None:
                last_b = b
            resolved.append((ep, last_b))
        active_map = _compute_active_seconds(resolved, budget)
        for bkey, secs in active_map.items():
            if bkey in buckets:
                buckets[bkey]["active_s"] += int(round(secs))
            else:
                sd_key = (sid, bkey[0])
                if sd_key in session_date_primary:
                    buckets[session_date_primary[sd_key][1]]["active_s"] += int(round(secs))

    return list(buckets.values())


def _collect_jsonl_provider(root_dir, prefix, parser_fn, cache, cutoff_ts, cutoff_date, errors, notes):
    budget = _ScanBudget(prefix, notes)
    live_keys = set()
    rows = []
    pending = 0
    # Inventory stays cheap after the parse deadline and keeps the pending count exact.
    files = sorted(_iter_recent_files(root_dir, ".jsonl", cutoff_ts), key=lambda item: item[1])
    for path_str, size, mtime_ns in files:
        cache_key = _cache_key(prefix, path_str)
        live_keys.add(cache_key)
        try:
            file_rows = _cached_usage_file(cache, cache_key, [size, mtime_ns], budget,
                                          lambda: parser_fn(path_str, cutoff_date, budget))
        except _ScanExpired:
            pending += 1
            continue
        except Exception as exc:
            errors.append(_short_err(prefix, exc))
            continue
        for r in file_rows:
            if r.get("date", "") >= cutoff_date:
                rows.append(r)

    _prune_usage_cache(cache, prefix, live_keys)
    budget.report(pending, "log line")

    return rows


def _prune_usage_cache(cache, provider, live_keys):
    prefix = f"{provider}::"
    for key in list(cache):
        if key.startswith(prefix) and key not in live_keys:
            del cache[key]


def _looks_like_path(s):
    return isinstance(s, str) and ("/" in s or chr(92) in s) and not UUID_RE.match(s.strip())


def _load_agy_folder_map(last_conv_path):
    """Map conversation UUID -> workspace folder from cache/last_conversations.json."""
    raw = _read_json_file(last_conv_path)
    mapping = {}
    if raw is None:
        return mapping

    def record(conv_id, folder):
        if isinstance(conv_id, str) and isinstance(folder, str):
            cid = conv_id.strip()
            fld = folder.strip()
            if UUID_RE.match(cid) and fld and cid not in mapping:
                mapping[cid] = fld

    def walk(node):
        if isinstance(node, dict):
            # Direct object with both id and folder fields
            cid = _first_present(node, ("conversation_id", "conversationId", "id", "last_conversation_id"))
            fld = _first_present(node, ("workspace", "folder", "cwd", "path", "root"))
            if isinstance(cid, str) and isinstance(fld, str):
                record(cid, fld)
            for k, v in node.items():
                if isinstance(v, str):
                    if _looks_like_path(k) and UUID_RE.match(v.strip()):
                        record(v, k)
                    elif UUID_RE.match(k.strip()) and _looks_like_path(v):
                        record(k, v)
                elif isinstance(v, dict):
                    sub_id = _first_present(v, ("conversation_id", "conversationId", "id", "last_conversation_id"))
                    sub_fld = _first_present(v, ("workspace", "folder", "cwd", "path", "root"))
                    if _looks_like_path(k) and isinstance(sub_id, str):
                        record(sub_id, k)
                    elif UUID_RE.match(k.strip()) and isinstance(sub_fld, str):
                        record(k, sub_fld)
                    else:
                        walk(v)
                elif isinstance(v, list):
                    walk(v)
        elif isinstance(node, list):
            for item in node:
                walk(item)

    walk(raw)
    return mapping


def _decode_agy_metadata(blob):
    """Read inferred, undocumented token and context fields from Antigravity metadata."""
    paths = {
        (1, 4, 1): "model",
        (1, 4, 2): "input",
        (1, 4, 3): "output",
        (1, 4, 5): "cache_read",
        (1, 9, 10, 1): "context_tokens",
        (1, 9, 10, 4): "context_window",
    }
    prefixes = {path[:i] for path in paths for i in range(1, len(path))}
    values = {}

    def varint(data, pos):
        value = 0
        for shift in range(0, 70, 7):
            byte = data[pos]
            pos += 1
            if shift == 63 and byte > 1:
                break
            value |= (byte & 127) << shift
            if byte < 128:
                return value, pos
        raise ValueError("invalid varint")

    def walk(data, prefix):
        pos = 0
        while pos < len(data):
            try:
                tag, pos = varint(data, pos)
                field, wire = divmod(tag, 8)
                if not field:
                    return
                path = prefix + (field,)
                if wire == 0:
                    value, pos = varint(data, pos)
                    if path in paths:
                        values[paths[path]] = value
                elif wire == 2:
                    length, pos = varint(data, pos)
                    end = pos + length
                    if end > len(data):
                        return
                    if path in prefixes:
                        walk(data[pos:end], path)
                    pos = end
                elif wire in (1, 5):
                    # Skip fixed-width fields without decoding them.
                    pos += 8 if wire == 1 else 4
                else:
                    return
            except (IndexError, ValueError):
                return

    if isinstance(blob, bytes):
        walk(memoryview(blob), ())
    return values


def _read_agy_db(path, date_str, budget):
    def read_with_uri(uri):
        rows = {}
        with closing(sqlite3.connect(uri, uri=True, timeout=0)) as conn:
            conn.set_progress_handler(budget.expired, 1000)
            cursor = conn.execute(
                "SELECT CASE WHEN length(data) <= ?1 THEN data END, length(data) > ?1 FROM gen_metadata",
                (MAX_LOG_LINE_BYTES,),
            )
            for blob, oversized in budget.sqlite_rows(cursor):
                if oversized:
                    budget.skipped += 1
                    continue
                if not isinstance(blob, bytes):
                    continue
                values = _decode_agy_metadata(blob)
                input_tokens = values.get("input", 0)
                output_tokens = values.get("output", 0)
                cache_read = values.get("cache_read", 0)
                if not (input_tokens or output_tokens or cache_read):
                    continue
                model = str(values.get("model", ""))
                row = rows.setdefault(model, {
                    "date": date_str,
                    "provider": "antigravity",
                    "model": model,
                    "input": 0,
                    "output": 0,
                    "cache_read": 0,
                    "cache_write": 0,
                    "sessions": 0,
                    "active_s": 0,
                    "estimated": True,
                })
                row["input"] += input_tokens
                row["output"] += output_tokens
                row["cache_read"] += cache_read
        return rows

    by_model = None
    try:
        try:
            by_model = read_with_uri(path.as_uri() + "?mode=ro")
        except sqlite3.OperationalError:
            by_model = read_with_uri(path.as_uri() + "?mode=ro&immutable=1")
    except sqlite3.Error:
        budget.check()
        raise

    if by_model:
        # A conversation with several models still counts as one session.
        primary = max(by_model.values(), key=lambda row: row["input"] + row["output"] + row["cache_read"])
        primary["sessions"] = 1
    return list(by_model.values()) if by_model else []


def _collect_antigravity_sessions(agy_root, cache, cutoff_ts, cutoff_date, now, errors, notes):
    """Read Antigravity token estimates and keep the file-time live signal."""
    budget = _ScanBudget("antigravity", notes)
    conv_dir = agy_root / "conversations"
    folder_map = _load_agy_folder_map(agy_root / "cache" / "last_conversations.json")
    rows = []
    live = []
    live_keys = set()
    files = []
    pending = 0

    try:
        _checked_path(conv_dir, stat.S_ISDIR)
        with os.scandir(conv_dir) as it:
            for entry in it:
                if not entry.name.endswith(".db"):
                    continue
                try:
                    st = entry.stat(follow_symlinks=False)
                except OSError:
                    continue
                if _is_link(st) or not stat.S_ISREG(st.st_mode):
                    continue

                mtime = st.st_mtime
                folder = folder_map.get(entry.name[:-3])
                if (now - mtime) <= AGY_LIVE_WINDOW_S:
                    birth = getattr(st, "st_birthtime", None)
                    if birth is None:
                        birth = st.st_ctime if IS_WINDOWS else min(st.st_ctime, mtime)
                    since_iso = datetime.fromtimestamp(birth, tz=timezone.utc).astimezone().isoformat(timespec="seconds")
                    live_item = {"provider": "antigravity", "since": since_iso}
                    if folder:
                        live_item["folder"] = folder
                    live.append((birth, live_item))

                if mtime >= cutoff_ts:
                    files.append((st.st_size, Path(entry.path), folder))
    except FileNotFoundError:
        pass
    except OSError as exc:
        errors.append(_short_err("antigravity", exc))

    for _, path, folder in sorted(files, key=lambda item: item[0]):
        key = _cache_key("antigravity", path)
        live_keys.add(key)
        try:
            st, wal = _sqlite_file_info(path)
        except OSError:
            continue

        # Metadata rows have no timestamp, so assign them to the file's local mtime day.
        date_str = _epoch_to_local_date(st.st_mtime)
        if date_str < cutoff_date:
            continue
        try:
            file_rows = _cached_usage_file(cache, key, _sqlite_stamp(st, wal) + [date_str], budget,
                                          lambda: _read_agy_db(path, date_str, budget))
        except _ScanExpired:
            pending += 1
            continue
        except sqlite3.Error:
            # Locked, incomplete, and older databases without this table are retried next run.
            continue
        project = _project_from_cwd(folder)
        rows.extend(dict(row, project=project) for row in file_rows)

    _prune_usage_cache(cache, "antigravity", live_keys)
    budget.report(pending, "SQLite record")
    live.sort(key=lambda x: x[0], reverse=True)
    return rows, [item for _, item in live]


def collect_usage(cache_dir, errors, live_out=None, *, notes=None):
    notes = [] if notes is None else notes
    try:
        cache_path = cache_dir / "usage-cache.json"
        raw_cache = _read_cache(cache_path)
        cache_files = raw_cache.get("files", {}) if isinstance(raw_cache, dict) and raw_cache.get("version") == USAGE_CACHE_VERSION else {}
        if not isinstance(cache_files, dict):
            cache_files = {}

        now = time.time()
        cutoff_ts = now - RETENTION_DAYS * 86400
        cutoff_date = (
            datetime.now(timezone.utc).astimezone().date() - timedelta(days=RETENTION_DAYS - 1)
        ).isoformat()

        all_rows = []
        home = Path.home()

        all_rows.extend(
            _collect_jsonl_provider(
                home / ".claude" / "projects",
                "claude",
                _parse_claude_file,
                cache_files,
                cutoff_ts,
                cutoff_date,
                errors,
                notes,
            )
        )
        opencode_db = _opencode_db_path(home)
        if opencode_db is not None:
            all_rows.extend(
                _collect_opencode_rows(
                    opencode_db,
                    cache_files,
                    cutoff_ts,
                    cutoff_date,
                    errors,
                    notes,
                )
            )
        all_rows.extend(
            _collect_jsonl_provider(
                home / ".codex" / "sessions",
                "codex",
                _parse_codex_file,
                cache_files,
                cutoff_ts,
                cutoff_date,
                errors,
                notes,
            )
        )
        agy_rows, agy_live = _collect_antigravity_sessions(
            home / ".gemini" / "antigravity-cli",
            cache_files,
            cutoff_ts,
            cutoff_date,
            now,
            errors,
            notes,
        )
        all_rows.extend(agy_rows)
        if isinstance(live_out, list):
            live_out.extend(agy_live)

        _write_json_atomic(cache_path, {"version": USAGE_CACHE_VERSION, "files": cache_files})

        merged = {}
        for r in all_rows:
            d = r.get("date") or ""
            if d < cutoff_date:
                continue
            key = (d, r.get("provider") or "", r.get("model") or "", r.get("project") or "")
            agg = merged.get(key)
            if agg is None:
                agg = {
                    "date": key[0],
                    "provider": key[1],
                    "model": key[2],
                    "input": 0,
                    "output": 0,
                    "cache_read": 0,
                    "cache_write": 0,
                    "sessions": 0,
                    "active_s": 0,
                    "project": key[3],
                }
                merged[key] = agg
            agg["input"] += int(r.get("input") or 0)
            agg["output"] += int(r.get("output") or 0)
            agg["cache_read"] += int(r.get("cache_read") or 0)
            agg["cache_write"] += int(r.get("cache_write") or 0)
            agg["sessions"] += int(r.get("sessions") or 0)
            agg["active_s"] += int(r.get("active_s") or 0)
            if r.get("estimated"):
                agg["estimated"] = True

        days = sorted(
            merged.values(),
            key=lambda x: (x["date"], x["provider"], x["model"], x["project"]),
        )
        return {"days": days}
    except Exception as exc:
        errors.append(_short_err("usage", exc))
        return None


# ---------------------------------------------------------------------------
# Limits & Installed
# ---------------------------------------------------------------------------

def _number(value):
    return type(value) in (int, float) and -sys.float_info.max <= value <= sys.float_info.max


def _limit_window(remaining, reset, minutes=None, group=None):
    if not _number(remaining):
        return None
    window = {
        "remaining": round(max(0, min(100, remaining)), 1),
        "resets_at": reset if _number(reset) and reset > 0 else None,
    }
    if _number(minutes):
        window["window_minutes"] = minutes
    if isinstance(group, str) and group.strip():
        window["group"] = group.strip()[:24].strip()
    return window


def _limit_windows(windows, read_at):
    """Validate windows from a cache or a file. Each one carries the time it was read."""
    out = {}
    for name, window in (windows.items() if isinstance(windows, dict) else ()):
        if not isinstance(window, dict):
            continue
        parsed = _limit_window(window.get("remaining"), window.get("resets_at"),
                               window.get("window_minutes"), window.get("group"))
        if parsed:
            at = window.get("read_at")
            out[name] = dict(parsed, read_at=at if _number(at) else read_at)
    return out


def _merge_windows(first, second):
    """Per window the newer reading wins, unless it only repeats a remembered number."""
    out = dict(first)
    for name, window in second.items():
        known = out.get(name)
        if known is not None:
            old, new = sorted((known, window), key=lambda item: item["read_at"])
            window = new
            if old["resets_at"] and old["resets_at"] > new["read_at"]:
                later = (new["resets_at"] or old["resets_at"]) - old["resets_at"]
                # Within one window the rest only shrinks. As much or more left, or an earlier reset,
                # is a remembered number that was written again.
                if later < -SAME_RESET_S or (later <= SAME_RESET_S and new["remaining"] >= old["remaining"]):
                    window = old
                elif not new["resets_at"]:
                    window = dict(new, resets_at=old["resets_at"])
            window = {**{key: old[key] for key in ("window_minutes", "group") if key in old}, **window}
        out[name] = window
    return out


def _reached(windows):
    """Is every model blocked? One empty model group stops only its own models."""
    groups = {}
    for window in windows.values():
        groups.setdefault(window.get("group"), []).append(window)
    untils = []
    for group in [groups[None]] if None in groups else groups.values():
        full = [window["resets_at"] for window in group if window["remaining"] == 0]
        if not full:
            return None
        untils.append(max(full) if all(full) else None)
    return {"until": min(untils) if all(untils) else None} if untils else None


def _limit_record(windows, now, source, reached=None, problem=None):
    """The provider's entry. After a reset nobody knows the number until the program is asked again."""
    windows = {name: dict(window, remaining=None, resets_at=None)
               if window["resets_at"] and window["resets_at"] <= now else window
               for name, window in windows.items()}
    if not windows and not problem:
        return None
    out = {"five": None, "week": None, **windows}
    if windows:
        out.update(source=source, read_at=max(window["read_at"] for window in windows.values()))
        known = any(window["remaining"] is not None for window in windows.values())
        if not reached or (reached.get("until") or now + 1) <= now or not known:
            reached = _reached(windows)
        if reached:
            out["reached"] = reached
    if problem:
        out["problem"] = problem
    return out


def _fresh_limits_file(path, now, ttl):
    data = _read_json_file(path)
    at = data.get("at") if isinstance(data, dict) else None
    return data if _number(at) and 0 <= now - at < ttl else None


def _find_rate_limits(value):
    if isinstance(value, dict):
        limits = value.get("rate_limits")
        if isinstance(limits, dict):
            return limits
        value = value.values()
    elif not isinstance(value, list):
        return None
    for child in value:
        found = _find_rate_limits(child)
        if found is not None:
            return found
    return None


def _codex_windows(limits, camel=False, group=None):
    """Windows of one limit, and Codex's word that it is cut off, from the app server or a session log."""
    keys = (("usedPercent", "windowDurationMins", "resetsAt", "rateLimitReachedType") if camel else
            ("used_percent", "window_minutes", "resets_at", "rate_limit_reached_type"))
    slug = _slug(group) if group else ""
    windows = {}
    for key in ("primary", "secondary"):
        window = limits.get(key)
        if not isinstance(window, dict):
            continue
        used, minutes, reset = (window.get(name) for name in keys[:3])
        if not _number(used) or not _number(minutes) or minutes < 1:
            continue
        minutes = int(minutes)
        name = ("five" if abs(minutes - 300) <= 30 else
                "week" if abs(minutes - 10080) <= 360 else
                "month" if abs(minutes - 43200) <= 1440 else f"window_{minutes}")
        windows[f"{name}_{slug}" if slug else name] = _limit_window(100 - used, reset, minutes, group)
    return windows, bool(limits.get(keys[3]))


def _codex_blocked(windows):
    """Codex says no while the numbers may still show a last percent: that window is the empty one."""
    for name, window in windows.items():
        if window["remaining"] <= 1 and "group" not in window:
            windows[name] = dict(window, remaining=0)
    return _reached({name: window for name, window in windows.items() if "group" not in window}) or {"until": None}


def _read_codex_limits(path, budget, now):
    """Read an append-only log backwards. Never date a measurement by file activity."""
    raced = False
    for line in _newest_log_lines(path, CODEX_LIMIT_TAIL_BYTES, budget):
        if '"rate_limits"' not in line:
            continue
        try:
            entry = json.loads(line)
            limits = _find_rate_limits(entry)
            at = _parse_iso_to_epoch(entry.get("timestamp") if isinstance(entry, dict) else None)[0]
        except (ValueError, RecursionError, OverflowError, OSError):
            continue
        if not at or at <= 0 or limits is None or limits.get("limit_id") not in (None, "codex"):
            continue
        if at > now:
            # A writer raced the start of this run. Retry this file on the next tick.
            raced = True
            continue
        windows, blocked = _codex_windows(limits)
        if windows:
            reached = _codex_blocked(windows) if blocked else None
            return {"windows": windows, "read_at": at, "reached": reached}, raced
    return None, raced


CODEX_LIMITS_CACHE_VERSION = 4


def _codex_log_limits(home, cache_dir, notes, now):
    """Cache each bounded tail separately. Directory sizes can lag open Windows writers."""
    budget = _ScanBudget("limits.codex", notes)
    path = cache_dir / "codex-limits.json"
    cached = _read_cache(path)
    old = cached.get("files") if isinstance(cached, dict) and cached.get("version") == CODEX_LIMITS_CACHE_VERSION else None
    old = old if isinstance(old, dict) else {}
    records = {}
    best = {}
    try:
        files = heapq.nlargest(24, _iter_recent_files(home / ".codex" / "sessions", ".jsonl", 0, budget),
                               key=lambda item: item[2])
        for filename, _, _ in files:
            budget.check()
            key = _cache_key("codex", filename)
            record = old.get(key)
            try:
                with _open_input(filename) as fh:
                    info = os.fstat(fh.fileno())
                    stamp = [info.st_dev, info.st_ino, fh.seek(0, os.SEEK_END), info.st_mtime_ns]
                if not isinstance(record, dict) or record.get("stamp") != stamp:
                    data, raced = _read_codex_limits(filename, budget, now)
                    # Appending an older event or a long non-quota tail cannot undo a reading.
                    previous = record.get("data") if isinstance(record, dict) else None
                    prior_stamp = record.get("stamp") if isinstance(record, dict) else None
                    if (isinstance(prior_stamp, list) and len(prior_stamp) == 4 and
                            prior_stamp[:2] == stamp[:2] and stamp[2] > prior_stamp[2] and
                            isinstance(previous, dict) and _number(previous.get("read_at")) and
                            (not data or previous["read_at"] > data["read_at"])):
                        data = previous
                    record = {"stamp": None if raced else stamp, "data": data}
            except OSError:
                # Keep the previous signature so a transient failure is retried.
                if not isinstance(record, dict):
                    continue
            records[key] = record
            data = record.get("data")
            if isinstance(data, dict) and _number(data.get("read_at")) and best.get("read_at", 0) < data["read_at"] <= now:
                best = data
    except _ScanExpired:
        notes.append("limits.codex: scan time limit reached")
        if not records:
            return {}
        for key, record in old.items():
            if len(records) >= 24:
                break
            records.setdefault(key, record)
    if records != old:
        _write_json_atomic(path, {"version": CODEX_LIMITS_CACHE_VERSION, "files": records})
    return best


OPENCODE_QUOTA_RE = re.compile(r"\bOpenCode Go usage limit reached\b", re.IGNORECASE)
OPENCODE_ERROR_RE = re.compile(r"^ERROR\s|(?:^|\s)level=ERROR\b|\bQuotaExceeded\b", re.IGNORECASE)
OPENCODE_RESET_RE = re.compile(r"\s*\(\s*(5-hour|weekly|monthly)\s*,\s*resets in\s+([^)]+)\)", re.IGNORECASE)
LOG_TIMESTAMP_RE = re.compile(r"\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?")
DURATION_PART_RE = re.compile(
    r"\s*(\d{1,4})\s*(weeks?|days?|hours?|minutes?|seconds?|[wdhms])", re.IGNORECASE
)
DURATION_SECONDS = {"w": 604800, "d": 86400, "h": 3600, "m": 60, "s": 1}


def _parse_opencode_limit(lines, now):
    """Read newest-first log lines and report an active, recognized reset window."""
    for line in lines:
        quota = OPENCODE_QUOTA_RE.search(line)
        if not quota or not OPENCODE_ERROR_RE.search(line):
            continue
        reset = OPENCODE_RESET_RE.match(line, quota.end())
        timestamp = LOG_TIMESTAMP_RE.search(line, 0, quota.start())
        if not reset or not timestamp:
            return None
        try:
            epoch, _ = _parse_iso_to_epoch(timestamp[0])
        except (OSError, OverflowError, ValueError):
            return None
        if epoch is None:
            return None

        window, duration = reset.groups()
        duration = duration.strip()
        if len(duration) > 80:
            return None
        seconds = 0
        pos = 0
        while pos < len(duration):
            part = DURATION_PART_RE.match(duration, pos)
            if not part:
                return None
            seconds += int(part[1]) * DURATION_SECONDS[part[2][0].lower()]
            pos = part.end()
        resets_at = epoch + seconds
        if seconds and resets_at > now:
            return {"reached": {"window": window.lower(), "resets_at": resets_at}, "source": "log"}
        return None
    return None


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse redirects so the bearer token can only reach the fixed endpoint host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _opencode_open(request, timeout):
    opener = urllib.request.build_opener(_NoRedirectHandler())
    return opener.open(request, timeout=timeout)


def _opencode_fetch_body(token):
    request = urllib.request.Request(
        OPENCODE_USAGE_URL,
        headers={"Authorization": f"Bearer {token}", "User-Agent": "herdr-control/1.0"},
        method="GET",
    )
    with _opencode_open(request, OPENCODE_USAGE_TIMEOUT) as response:
        body = response.read(OPENCODE_USAGE_MAX_BYTES + 1)
    if len(body) > OPENCODE_USAGE_MAX_BYTES:
        raise ValueError("response too large")
    return body


def _opencode_usage_windows(payload):
    """Normalize the documented Go usage reply. Any bad field invalidates the body."""
    if not isinstance(payload, dict):
        return None
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        return None
    windows = {}
    for api_name, key, minutes in OPENCODE_USAGE_WINDOWS:
        item = usage.get(api_name)
        if not isinstance(item, dict):
            return None
        status = item.get("status")
        percent_used = item.get("percent")
        if status not in ("ok", "rate-limited"):
            return None
        if type(percent_used) not in (int, float) or not 0 <= percent_used <= 100:
            return None
        reset_text = item.get("resetsAt")
        if not isinstance(reset_text, str):
            return None
        try:
            resets_at, _ = _parse_iso_to_epoch(reset_text)
        except (OSError, OverflowError, ValueError):
            return None
        if resets_at is None or resets_at <= 0:
            return None
        windows[key] = {
            "remaining": round(100 - float(percent_used), 1),
            "resets_at": resets_at,
            "window_minutes": minutes,
            "status": status,
        }
    return windows


def _cached_opencode_windows(value, read_at):
    if not isinstance(value, dict) or not _number(read_at) or read_at <= 0:
        return None
    clean = {}
    for _, key, minutes in OPENCODE_USAGE_WINDOWS:
        window = value.get(key)
        if not isinstance(window, dict):
            return None
        remaining = window.get("remaining")
        resets_at = window.get("resets_at")
        status = window.get("status")
        if not _number(remaining) or not 0 <= remaining <= 100:
            return None
        if not _number(resets_at) or resets_at <= 0:
            return None
        if window.get("window_minutes") != minutes or status not in ("ok", "rate-limited"):
            return None
        clean[key] = {
            "remaining": round(float(remaining), 1),
            "resets_at": resets_at,
            "window_minutes": minutes,
            "status": status,
        }
    clean["read_at"] = read_at
    return clean


def _opencode_data_dirs(home):
    """Candidate OpenCode data directories, in the order OpenCode itself prefers."""
    candidates = []

    def add(directory):
        path = Path(directory)
        if path not in candidates:
            candidates.append(path)

    xdg = os.environ.get("XDG_DATA_HOME")
    if xdg:
        add(Path(xdg) / "opencode")
    if IS_WINDOWS:
        for name in ("APPDATA", "LOCALAPPDATA"):
            base = os.environ.get(name)
            if base:
                add(Path(base) / "opencode")
                add(Path(base) / "opencode" / "Data")
    add(home / ".local" / "share" / "opencode")
    if IS_MACOS:
        add(home / "Library" / "Application Support" / "opencode")
    return candidates


def _opencode_db_override(home):
    value = os.environ.get("OPENCODE_DB")
    if not value:
        return None
    if value == ":memory:":
        return False
    path = Path(value)
    if not path.is_absolute():
        directories = _opencode_data_dirs(home)
        base = directories[0] if directories else home / ".local" / "share" / "opencode"
        path = base / path
    return path


def _opencode_mtime(path):
    try:
        return path.stat().st_mtime
    except OSError:
        return 0


def _opencode_db_candidates(home):
    override = _opencode_db_override(home)
    if override is False:
        return []
    if override is not None:
        return [override]

    directories = _opencode_data_dirs(home)
    found = []
    for directory in directories:
        try:
            main = directory / "opencode.db"
            if main.is_file() and not main.is_symlink():
                found.append(main)
            channels = [p for p in directory.glob("opencode-*.db") if p.is_file() and not p.is_symlink()]
        except OSError:
            channels = []
        found.extend(sorted(channels, key=_opencode_mtime, reverse=True))
    if found:
        return found
    return [directories[0] / "opencode.db"] if directories else []


def _opencode_db_path(home):
    candidates = _opencode_db_candidates(home)
    return candidates[0] if candidates else None


def _normalize_opencode_provider(value):
    return re.sub(r"[^a-z0-9]+", "-", str(value).strip().lower()).strip("-")


def _opencode_key_lookup_disabled():
    return os.environ.get(OPENCODE_GO_KEY_LOOKUP_ENV, "").strip().lower() == "0"


def _opencode_key_from_value(value):
    """Return (key, stored type) from one credential value. Never returns OAuth material."""
    if not isinstance(value, str) or len(value) > MAX_LOG_LINE_BYTES:
        return None, "unknown"
    try:
        data = json.loads(value)
    except (TypeError, ValueError):
        return None, "unknown"
    if not isinstance(data, dict):
        return None, "unknown"
    cred_type = data.get("type")
    if not isinstance(cred_type, str):
        return None, "unknown"
    cred_type = cred_type.strip().lower()
    if cred_type not in OPENCODE_GO_API_TYPES:
        return None, cred_type or "unknown"
    key = data.get("key")
    if not isinstance(key, str):
        return None, cred_type
    key = key.strip()
    if not key or len(key) > OPENCODE_GO_MAX_KEY_CHARS or "\r" in key or "\n" in key:
        return None, cred_type
    return key, cred_type


def _read_opencode_credentials(path):
    """Read only Go credential rows from the store. Return (rows, state)."""
    if path is None:
        return [], "no_db"
    try:
        conn = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=2.0)
    except (OSError, ValueError, sqlite3.Error):
        return [], "unreadable"
    try:
        conn.row_factory = sqlite3.Row
        cur = conn.cursor()
        cur.execute("SELECT name FROM sqlite_master WHERE type='table'")
        tables = {row["name"] for row in cur.fetchall()}
        table = next((name for name in OPENCODE_GO_CREDENTIAL_TABLES if name in tables), None)
        if table is None:
            return [], "no_table"

        cur.execute(f'PRAGMA table_info("{table}")')
        columns = [row["name"] for row in cur.fetchall()]
        id_cols = [
            name for name in ("integration_id", "connector_id", "provider_id", "provider")
            if name in columns
        ]
        value_col = next((name for name in ("value", "data", "secret") if name in columns), None)
        if not id_cols or value_col is None:
            return [], "unknown_schema"

        provider_expr = "COALESCE(" + ", ".join(
            f'NULLIF(trim("{name}"), \'\')' for name in id_cols
        ) + ")"
        select = [f"{provider_expr} AS provider", f'"{value_col}" AS value']
        for optional in ("active", "time_updated", "method_id"):
            if optional in columns:
                select.append(f'"{optional}" AS {optional}')
        order = []
        if "active" in columns:
            order.append('COALESCE("active", 0) DESC')
        if "time_updated" in columns:
            order.append('"time_updated" DESC')
        sql = f'SELECT {", ".join(select)} FROM "{table}"'
        matches = []
        for name in id_cols:
            matches.append(
                f'trim(lower(replace(replace(replace(trim("{name}"), \' \', \'-\'), \'_\', \'-\'), \'/\', \'-\')), \'-\') = ?'
            )
        sql += f" WHERE {' OR '.join(matches)}"
        if order:
            sql += f" ORDER BY {', '.join(order)}"
        cur.execute(sql, tuple(OPENCODE_GO_PROVIDER for _ in id_cols))
        return [dict(row) for row in cur.fetchall()], "ok"
    except (OSError, ValueError, sqlite3.Error):
        return [], "unreadable"
    finally:
        conn.close()


def _pick_opencode_go_key(rows):
    active = [row for row in rows if row.get("active") in (1, True, "1")]
    if active:
        rows = active
    first_type = "unknown"
    for row in rows:
        key, cred_type = _opencode_key_from_value(row.get("value"))
        if cred_type != "unknown" and first_type == "unknown":
            first_type = cred_type
        if key:
            return key, cred_type
    return None, first_type


def _read_opencode_legacy_key(home):
    for directory in _opencode_data_dirs(home):
        path = directory / "auth.json"
        try:
            if not path.is_file() or path.is_symlink():
                continue
        except OSError:
            continue
        data = _read_json_file(path)
        if not isinstance(data, dict):
            return None, {"source": "auth.json", "type": "unknown"}
        entry = None
        for name in data:
            if _normalize_opencode_provider(name) == OPENCODE_GO_PROVIDER:
                entry = data[name]
                break
        if not isinstance(entry, dict):
            return None, {"source": "auth.json", "type": "none"}
        cred_type = entry.get("type")
        if isinstance(cred_type, str) and cred_type.strip().lower() in OPENCODE_GO_API_TYPES:
            key = entry.get("key")
            if isinstance(key, str):
                key = key.strip()
                if key and len(key) <= OPENCODE_GO_MAX_KEY_CHARS and "\r" not in key and "\n" not in key:
                    return key, {"source": "auth.json", "type": cred_type.strip().lower()}
        return None, {
            "source": "auth.json",
            "type": cred_type.strip().lower() if isinstance(cred_type, str) and cred_type.strip() else "unknown",
        }
    return None, {"source": "none", "type": "none"}


def opencode_go_token(home=None, notes=None):
    """Find the Go API key without logging it. Returns (key, safe metadata)."""
    env_token = os.environ.get("OPENCODE_GO_API_KEY")
    if env_token and env_token.strip():
        return env_token.strip(), {"source": "env", "type": "api"}
    if _opencode_key_lookup_disabled():
        return None, {"source": "disabled", "type": "none"}

    base_home = Path.home() if home is None else Path(home)
    schema_issue = None
    for path in _opencode_db_candidates(base_home):
        rows, state = _read_opencode_credentials(path)
        if state in ("no_table", "unknown_schema"):
            schema_issue = state
        if not rows:
            continue
        key, cred_type = _pick_opencode_go_key(rows)
        if key:
            return key, {"source": "store", "type": cred_type}
        # A Go row exists but is not an API key (for example an OAuth/Console login).
        return None, {"source": "store", "type": cred_type}

    if schema_issue and notes is not None:
        notes.append(
            "opencode key lookup: credential table not found"
            if schema_issue == "no_table"
            else "opencode key lookup: unknown credential schema"
        )
    return _read_opencode_legacy_key(base_home)


def opencode_usage(cache_dir, now, errors, notes=None, home=None):
    """Read the live Go quota when the API key is present. Never stores or prints the key."""
    token, _source = opencode_go_token(home, notes)
    if not token:
        return None

    path = cache_dir / "opencode-usage.json"
    cached = _read_cache(path)
    if not isinstance(cached, dict):
        cached = {}
    fetched_at = cached.get("fetched_at")
    checked_at = cached.get("checked_at")
    windows = _cached_opencode_windows(cached.get("windows"), fetched_at)
    if _number(checked_at) and 0 <= now - checked_at < OPENCODE_USAGE_INTERVAL:
        return windows

    fresh = None
    try:
        body = _opencode_fetch_body(token)
    except urllib.error.HTTPError as exc:
        errors.append(f"opencode usage: HTTP {int(exc.code)}")
    except (urllib.error.URLError, socket.timeout, TimeoutError) as exc:
        reason = getattr(exc, "reason", None)
        if isinstance(exc, (socket.timeout, TimeoutError)) or isinstance(reason, (socket.timeout, TimeoutError)):
            errors.append("opencode usage: timeout")
        else:
            errors.append(f"opencode usage: {type(exc).__name__[:40]}")
    except ValueError:
        errors.append("opencode usage: response too large")
    except Exception as exc:
        errors.append(f"opencode usage: {type(exc).__name__[:40]}")
    else:
        try:
            payload = json.loads(body)
        except (TypeError, ValueError):
            errors.append("opencode usage: invalid response")
        else:
            fresh = _opencode_usage_windows(payload)
            if fresh is None:
                errors.append("opencode usage: invalid response")

    if fresh is not None:
        record = _cached_opencode_windows(fresh, now)
        _write_json_atomic(path, {"fetched_at": now, "checked_at": now, "ok": True, "windows": fresh})
        return record

    # Record the failed check so the endpoint is not called again within the interval.
    _write_json_atomic(path, {
        "fetched_at": fetched_at,
        "checked_at": now,
        "ok": False,
        "windows": cached.get("windows"),
    })
    return windows


def opencode_limits(home, now, cache_dir=None, errors=None, notes=None):
    path = home / ".local" / "share" / "opencode" / "log" / "opencode.log"
    try:
        log_limits = _parse_opencode_limit(_newest_log_lines(path, OPENCODE_LIMIT_TAIL_BYTES), now)
    except OSError:
        log_limits = None
    api_limits = (
        opencode_usage(cache_dir, now, [] if errors is None else errors, notes=notes, home=home)
        if cache_dir is not None
        else None
    )
    if api_limits:
        if log_limits and isinstance(log_limits.get("reached"), dict):
            api_limits["reached"] = log_limits["reached"]
        api_limits["source"] = "api"
        return api_limits
    return log_limits


class _Unanswered(Exception):
    """A question without usable numbers. The text is one of ours and is shown on the card."""


class _JobBasicLimits(ctypes.Structure):
    _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64), ("flags", ctypes.c_uint32),
                ("min_set", ctypes.c_size_t), ("max_set", ctypes.c_size_t), ("active", ctypes.c_uint32),
                ("affinity", ctypes.c_size_t), ("priority", ctypes.c_uint32), ("scheduling", ctypes.c_uint32)]


class _JobLimits(ctypes.Structure):
    _fields_ = [("basic", _JobBasicLimits), ("io", ctypes.c_uint64 * 6), ("memory", ctypes.c_size_t * 4)]


class _WindowsJob:
    """Holds a process and all its children. Closing it ends them, also when the collector itself is ended.

    It refuses no process: Windows Terminal may already have opened a window for a refused one.
    """

    def __init__(self):
        self.kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        self.kernel32.CreateJobObjectW.restype = ctypes.c_void_p
        self.handle = ctypes.c_void_p(self.kernel32.CreateJobObjectW(None, None))
        limits = _JobLimits()
        limits.basic.flags = 0x2000  # KILL_ON_JOB_CLOSE
        if not self.handle or not self.kernel32.SetInformationJobObject(
                self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise OSError("job object unavailable")

    def adopt(self, proc):
        """Take in a process that was created suspended, then let it run."""
        handle = ctypes.c_void_p(int(proc._handle))
        if not self.kernel32.AssignProcessToJobObject(self.handle, handle) or ctypes.WinDLL("ntdll").NtResumeProcess(handle):
            raise OSError("job object refused the process")

    def close(self):
        self.kernel32.TerminateJobObject(self.handle, 1)
        self.kernel32.CloseHandle(self.handle)


def _question_env():
    env = {key: value for key, value in os.environ.items() if not API_KEY_RE.fullmatch(key)}
    env[AGY_NO_UPDATE_ENV] = "1"
    return env


def _question(cmd, cwd, requests=(), answer=None, timeout=ASK_TIMEOUT):
    """Ask a program without a window and end its whole process tree.

    With `answer`, return its first result for a JSON line; otherwise return all output.
    """
    deadline = time.monotonic() + timeout
    lines = Queue()
    job = _WindowsJob() if IS_WINDOWS else None
    proc = None

    def read(pipe):
        size = 0
        try:
            with pipe:
                while size <= MAX_COMMAND_BYTES:
                    line = pipe.readline(MAX_COMMAND_BYTES)
                    if not line:
                        break
                    size += len(line)
                    lines.put(line)
        except (OSError, ValueError):
            pass
        lines.put(None)

    try:
        proc = subprocess.Popen(
            cmd, cwd=str(cwd), env=_question_env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, start_new_session=not IS_WINDOWS,
            creationflags=CREATE_NO_WINDOW | (0x4 if job else 0))  # CREATE_SUSPENDED
        if job:
            job.adopt(proc)
        Thread(target=read, args=(proc.stdout,), daemon=True).start()
        try:
            for request in requests:
                proc.stdin.write((json.dumps(request, separators=(",", ":")) + "\n").encode())
            proc.stdin.flush()
            if answer is None:
                proc.stdin.close()
        except OSError:
            pass
        text = b""
        while True:
            try:
                line = lines.get(timeout=max(0, deadline - time.monotonic()))
            except Empty:
                raise subprocess.TimeoutExpired(cmd, timeout) from None
            if line is None:
                break
            if answer is None:
                text += line
                continue
            try:
                found = answer(json.loads(line))
            except (ValueError, AttributeError, RecursionError):
                continue
            if found is not None:
                return found
        if answer is None:
            return text.decode("utf-8", "replace")
        raise _Unanswered("no answer")
    finally:
        if proc is not None:
            try:
                proc.stdin.close()
            except OSError:
                pass
            try:
                # It ends by itself when its input closes; what is still there afterwards is ended.
                if proc.returncode is None and sys.exc_info()[0] is None:
                    proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                pass
        if job:
            job.close()
        elif proc is not None:
            try:
                os.killpg(proc.pid, 9)
            except OSError:
                pass
        if proc is not None:
            try:
                proc.kill()
                proc.wait(timeout=2)
            except (OSError, subprocess.TimeoutExpired):
                pass


def _slug(name):
    return "_".join(re.findall(r"[a-z0-9]+", name.lower()))[:40]


def _reset_time(value):
    try:
        return _parse_any_ts(value)[0]
    except (OverflowError, OSError, ValueError):
        return None


def _claude_usage_window(item, minutes, group=None):
    if not isinstance(item, dict):
        return None
    used, precise = item.get("utilization"), item.get("utilization_precise")
    # A blocked account can still read just under 100 in the precise number.
    if _number(precise) and not (_number(used) and used >= 100):
        used = precise
    return _limit_window(100 - used, _reset_time(item.get("resets_at")), minutes, group) if _number(used) else None


def _claude_usage_windows(payload):
    """Normalize the get_usage reply. Only account and model windows survive."""
    limits = payload.get("rate_limits") if isinstance(payload, dict) else None
    if not isinstance(limits, dict):
        return {}
    windows = {"five": _claude_usage_window(limits.get("five_hour"), 300),
               "week": _claude_usage_window(limits.get("seven_day"), 10080)}
    models = limits.get("model_scoped")
    for row in models if isinstance(models, list) else ():
        name = row.get("display_name") if isinstance(row, dict) else None
        slug = _slug(name) if isinstance(name, str) else ""
        if slug and len(windows) < 2 + MODEL_WINDOWS_MAX:
            window = _claude_usage_window(row, 10080, name)
            if window:
                windows.setdefault(f"week_{slug}", window)
    return {name: window for name, window in windows.items() if window}


def _claude_answer(message):
    if message.get("type") != "control_response":
        return None
    response = message.get("response")
    if not isinstance(response, dict) or response.get("subtype") != "success":
        raise _Unanswered("no answer")
    return response.get("response") or {}


def _ask_claude(binary, cwd):
    payload = _question(
        [binary, "-p", "--no-session-persistence", "--setting-sources=",
         "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
        cwd, [CLAUDE_USAGE_REQUEST], _claude_answer)
    windows = _claude_usage_windows(payload)
    if not windows:
        raise _Unanswered("no plan limits for this login")
    return windows, None


def _codex_answer(message):
    return message if message.get("id") == 2 else None


def _ask_codex(binary, cwd):
    message = _question([binary, "app-server"], cwd, CODEX_USAGE_REQUESTS, _codex_answer)
    result = message.get("result")
    if not isinstance(result, dict):
        raise _Unanswered("not signed in" if SIGN_IN_RE.search(json.dumps(message.get("error"))) else "no answer")
    return _codex_usage(result)


def _codex_usage(result):
    by_id = result.get("rateLimitsByLimitId")
    by_id = by_id if isinstance(by_id, dict) else {}
    main = by_id.get("codex") or result.get("rateLimits")
    if not isinstance(main, dict):
        raise _Unanswered("no plan limits for this login")
    windows, blocked = _codex_windows(main, camel=True)
    for key, limits in list(by_id.items())[:MODEL_WINDOWS_MAX + 1]:
        if key != "codex" and isinstance(limits, dict) and limits is not main:
            for name, window in _codex_windows(limits, camel=True, group=str(limits.get("limitName") or key))[0].items():
                windows.setdefault(name, window)
    if not windows:
        raise _Unanswered("no plan limits for this login")
    # Codex's own yes or no. Its percentages must not be read as "allowed".
    blocked = blocked or result.get("ordinaryUsageAllowed") is False
    return windows, _codex_blocked(windows) if blocked else None


def _agy_version(binary):
    """Read the version from the program file. Starting an old agy, even for this, can open its updater's window."""
    try:
        with open(binary, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as data:
            at = data.find(b"\xff Go buildinf:")
            found = re.search(rb"(\d+)\.(\d+)\.(\d+)", data[at:at + 16384]) if at >= 0 else None
    except (OSError, ValueError):
        return None
    return tuple(map(int, found.groups())) if found else None


def _ask_agy(binary, cwd):
    if IS_WINDOWS:
        version = _agy_version(binary)
        if version is None:
            raise _Unanswered("version unknown, not asked")
        if version < AGY_MIN_VERSION_WINDOWS:
            raise _Unanswered("update Antigravity to see its limits")
    text = _question([binary, "usage", "--json"], cwd)
    try:
        windows = _agy_windows(json.loads(text))
    except (ValueError, RecursionError):
        windows = {}
    if not windows:
        raise _Unanswered("not signed in" if SIGN_IN_RE.search(text) else "no answer")
    return windows, None


def _agy_windows(payload):
    """Both model groups: Gemini as five/week, the others with their name in the key."""
    try:
        groups = payload["command"]["data"]["groups"]
    except (KeyError, TypeError):
        return {}
    windows = {}
    for group in groups if isinstance(groups, list) else ():
        if not isinstance(group, dict) or not isinstance(group.get("buckets"), list):
            continue
        name = re.sub(r"\s+models$", "", str(group.get("name") or ""), flags=re.IGNORECASE)
        slug = _slug(name)
        for bucket in group["buckets"]:
            kind = {"5h": ("five", 300), "weekly": ("week", 10080)}.get(
                bucket.get("window") if isinstance(bucket, dict) else None)
            fraction = bucket.get("remaining_fraction") if kind else None
            if slug and _number(fraction):
                windows[kind[0] if slug == "gemini" else f"{kind[0]}_{slug}"] = _limit_window(
                    fraction * 100, _reset_time(bucket.get("reset_time")), kind[1], name)
    return windows


ASK_PROGRAMS = {"claude": ("claude", _ask_claude), "codex": ("codex", _ask_codex), "antigravity": ("agy", _ask_agy)}


def _command_search_path(home=None):
    base_home = Path.home() if home is None else Path(home)
    return os.pathsep.join(
        p for p in (
            os.environ.get("PATH", ""),
            str(base_home / ".opencode" / "bin"),
            str(base_home / ".local" / "bin"),
        ) if p
    )


def _find_program(command, home=None):
    return shutil.which(command, path=_command_search_path(home))


def _take_lock(path):
    """One question at a time per program, also between two Herdr windows."""
    try:
        os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        return True
    except FileExistsError:
        try:
            if abs(time.time() - path.stat().st_mtime) > ASK_LOCK_STALE:
                path.unlink()  # its owner was ended; the next run asks
        except OSError:
            pass
    except OSError:
        pass
    return False


def _asked_limits(provider, cache_dir, now, errors, home=None, fresh=False):
    """The program's last good answer and its own time. Asks again when that is due."""
    command, ask = ASK_PROGRAMS[provider]
    binary = _find_program(command, home)
    if not binary or os.environ.get(f"HERDR_CONTROL_{command.upper()}_PROBE", "").strip() == "0":
        return {}
    path = cache_dir / ASK_CACHE_FILES[provider]

    def load():
        cached = _read_cache(path)
        cached = cached if isinstance(cached, dict) and cached.get("version") == ASK_CACHE_VERSION else {}
        asked_at = cached.get("asked_at")
        age = now - asked_at if _number(asked_at) else -1
        return cached, not 0 <= age < (ASK_FRESH_INTERVAL if fresh else ASK_INTERVAL)

    cached, due = load()
    lock = path.with_suffix(".lock")
    if due:
        try:
            _make_cache_dir(cache_dir)
        except OSError:
            return cached
        if _take_lock(lock):
            try:
                cached, due = load()
                if due:
                    # Written first: a question that is cut off counts as asked too.
                    cached = dict(cached, version=ASK_CACHE_VERSION, asked_at=now, problem="no answer")
                    _write_json_atomic(path, cached)
                    try:
                        windows, reached = ask(binary, cache_dir)
                        cached.update(windows=windows, reached=reached, read_at=now, problem=None)
                    except _Unanswered as exc:
                        cached["problem"] = str(exc)
                    except Exception as exc:
                        errors.append(f"limits.{provider}: {type(exc).__name__}")
                    _write_json_atomic(path, cached)
            finally:
                try:
                    lock.unlink()
                except OSError:
                    pass
    return cached


def _program_limits(provider, cache_dir, now, errors, notes, home, fresh, *, log_only=False):
    if log_only:
        command = ASK_PROGRAMS[provider][0]
        disabled = os.environ.get(f"HERDR_CONTROL_{command.upper()}_PROBE", "").strip() == "0"
        asked = None if disabled else _read_cache(cache_dir / ASK_CACHE_FILES[provider])
        if not isinstance(asked, dict) or asked.get("version") != ASK_CACHE_VERSION:
            asked = {}
    else:
        asked = _asked_limits(provider, cache_dir, now, errors, home, fresh)
    if not _number(asked.get("read_at")) or not 0 < asked["read_at"] <= now:
        asked = {"problem": asked.get("problem")}
    windows = _limit_windows(asked.get("windows"), asked.get("read_at"))
    reached, problem, source = asked.get("reached"), asked.get("problem"), "cli"
    # Codex session events and Claude plugin readings can arrive between CLI probes.
    other, at = None, None
    if provider == "claude":
        data = _fresh_limits_file(home / ".claude" / "limits-claude.json", now, 6 * 3600)
        if data:
            other, at = data.get("claude"), data["at"]
    elif provider == "codex":
        data = _codex_log_limits(home, cache_dir, notes, now)
        at = data.get("read_at")
        if _number(at) and (asked.get("read_at") or 0) < at <= now:
            other = data.get("windows")
            if not reached or (reached.get("until") or now + 1) <= now:
                reached = data.get("reached")
    else:
        data = _fresh_limits_file(home / ".claude" / "limits.json", now, 3600)
        if data and isinstance(data.get("agy"), dict) and isinstance(data["agy"].get("gemini"), dict):
            at = data["at"]
            other = data["agy"]["gemini"]
    if provider != "codex" and isinstance(other, dict):
        ttl = 3600 if provider == "antigravity" else 6 * 3600
        local = {}
        for name in ("five", "week"):
            item = other.get(name)
            if not isinstance(item, dict):
                continue
            stamp = item.get("read_at", at)
            left = item.get("remaining")
            reset = item.get("resets_at")
            group = "Gemini" if provider == "antigravity" else None
            if (not _number(stamp) or not now - ttl < stamp <= at or
                    not _number(left) or not 0 <= left <= 100 or
                    (reset is not None and (not _number(reset) or reset <= now)) or
                    item.get("group") not in (None, group)):
                continue
            known = windows.get(name)
            if known and (stamp <= known["read_at"] or
                          (not reset and not known["resets_at"] and left >= known["remaining"])):
                continue
            local[name] = dict(_limit_window(left, reset, group=group), read_at=stamp, snapshot=True)
        other = local
    else:
        other = _limit_windows(other, at)
    if other:
        windows = _merge_windows(windows, other)
        if max(w["read_at"] for w in windows.values()) > (asked.get("read_at") or 0):
            source = "log" if provider == "codex" else "file"
    result = _limit_record(windows, now, source, reached, problem)
    if result and asked.get("read_at"):
        result["cli_at"] = asked["read_at"]
    return result


def collect_limits(cache_dir, errors, home=None, now=None, *, notes=None, fresh=False):
    home = Path.home() if home is None else home
    now = time.time() if now is None else now
    notes = [] if notes is None else notes
    out = dict.fromkeys(LIMIT_PROVIDERS)
    with ThreadPoolExecutor(max_workers=len(ASK_PROGRAMS)) as pool:
        futures = {name: pool.submit(_program_limits, name, cache_dir, now, errors, notes, home, fresh)
                   for name in ASK_PROGRAMS}
        out["opencode"] = opencode_limits(home, now, cache_dir, errors, notes)
        for name, future in futures.items():
            try:
                out[name] = future.result()
            except Exception as exc:
                errors.append(f"limits.{name}: {type(exc).__name__}")
    return out


def collect_installed(errors, home=None):
    cmds = ("claude", "opencode", "codex", "agy", "pi", "gemini")
    base_home = Path.home() if home is None else Path(home)
    search_path = _command_search_path(base_home)
    try:
        return {cmd: shutil.which(cmd, path=search_path) is not None for cmd in cmds}
    except Exception as exc:
        errors.append(_short_err("installed", exc))
        return None


def collect_ssh_hosts(home=None):
    """Read simple SSH Host/HostName pairs without expanding wildcards."""
    path = (Path.home() if home is None else Path(home)) / ".ssh" / "config"
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    aliases, hostname = [], None
    out = []
    def flush():
        if hostname:
            out.extend({"alias": alias, "hostname": hostname} for alias in aliases)
    for line in lines:
        try:
            parts = shlex.split(line, comments=True)
        except ValueError:
            continue
        if len(parts) < 2:
            continue
        key, value = parts[0].lower(), parts[1]
        if key == "host":
            flush()
            aliases = [item for item in parts[1:] if not any(c in item for c in "*?!")]
            hostname = None
        elif key == "hostname" and aliases:
            hostname = value
    flush()
    return out[:1000]


# ---------------------------------------------------------------------------
# Network traffic
# ---------------------------------------------------------------------------

def _should_skip_iface(name):
    s = (name or "").strip().lower()
    if not s:
        return True
    if s == "lo" or s == "loopback" or s.startswith("loopback ") or (s.startswith("lo") and s[2:].isdigit()):
        return True
    return any(s.startswith(pfx) for pfx in SKIP_IFACE_PREFIXES)


def _date_dict_to_str(d_obj):
    if not isinstance(d_obj, dict):
        return None
    y = d_obj.get("year")
    m = d_obj.get("month")
    d = d_obj.get("day")
    if isinstance(y, int) and isinstance(m, int) and isinstance(d, int) and y > 0 and 1 <= m <= 12 and 1 <= d <= 31:
        return f"{y:04d}-{m:02d}-{d:02d}"
    return None


def _date_str_to_iso(date_str):
    try:
        dt = datetime.strptime(date_str, "%Y-%m-%d").astimezone()
        return dt.isoformat(timespec="seconds")
    except ValueError:
        return _now_iso()


def _collect_network_vnstat(vnstat_bin, cutoff_date):
    res = _run([vnstat_bin, "--json", "d"], timeout=CMD_TIMEOUT)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"vnstat exited {res.returncode}")
    data = json.loads(res.stdout)
    ver_raw = str(data.get("jsonversion") or "1").split(".", 1)[0]
    json_ver = int(ver_raw) if ver_raw.isdigit() else 1
    mult = 1 if json_ver >= 2 else 1024

    ifaces = []
    days_map = {}
    earliest_created = None
    earliest_day = None

    for iface in data.get("interfaces") or []:
        if not isinstance(iface, dict):
            continue
        name = (iface.get("name") or iface.get("id") or "").strip()
        if _should_skip_iface(name):
            continue
        ifaces.append(name)

        created_obj = iface.get("created")
        if isinstance(created_obj, dict):
            c_str = _date_dict_to_str(created_obj.get("date") if isinstance(created_obj.get("date"), dict) else created_obj)
            if c_str and (earliest_created is None or c_str < earliest_created):
                earliest_created = c_str

        traffic = iface.get("traffic") or {}
        day_list = traffic.get("day") if isinstance(traffic.get("day"), list) else traffic.get("days")
        if not isinstance(day_list, list):
            continue
        for entry in day_list:
            if not isinstance(entry, dict):
                continue
            d_str = _date_dict_to_str(entry.get("date"))
            if not d_str:
                continue
            if earliest_day is None or d_str < earliest_day:
                earliest_day = d_str
            if d_str < cutoff_date:
                continue
            rx_b = max(0, int(entry.get("rx") or 0) * mult)
            tx_b = max(0, int(entry.get("tx") or 0) * mult)
            rec = days_map.get(d_str)
            if rec is None:
                days_map[d_str] = {"rx_b": rx_b, "tx_b": tx_b}
            else:
                rec["rx_b"] += rx_b
                rec["tx_b"] += tx_b

    if not ifaces:
        raise RuntimeError("vnstat returned no interfaces")

    since_date = earliest_created or earliest_day
    since_iso = _date_str_to_iso(since_date) if since_date else _now_iso()
    days = [
        {"date": d, "rx_b": v["rx_b"], "tx_b": v["tx_b"]}
        for d, v in sorted(days_map.items())
    ]
    return {
        "source": "vnstat",
        "ifaces": sorted(set(ifaces)),
        "days": days,
        "since": since_iso,
        "resets": 0,
    }


def _read_iface_counters_linux():
    counters = {}
    with open(_linux_sys_path("proc", "net", "dev"), "r", encoding="utf-8") as f:
        for line in f:
            if ":" not in line:
                continue
            iface_raw, rest = line.split(":", 1)
            name = iface_raw.strip()
            if _should_skip_iface(name):
                continue
            cols = rest.split()
            if len(cols) < 9:
                continue
            if not (cols[0].isdigit() and cols[8].isdigit()):
                continue
            counters[name] = (int(cols[0]), int(cols[8]))
    return counters


def _read_iface_counters_macos():
    res = _run(["netstat", "-ib"], timeout=CMD_TIMEOUT)
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"netstat exited {res.returncode}")

    lines = res.stdout.splitlines()
    tail_cols = None
    ib_idx = None
    ob_idx = None
    counters = {}
    seen_link = set()

    for line in lines:
        parts = line.split()
        if not parts:
            continue
        if tail_cols is None:
            if parts[0] == "Name" and "Ipkts" in parts and "Ibytes" in parts and "Obytes" in parts:
                tail_cols = parts[parts.index("Ipkts"):]
                ib_idx = tail_cols.index("Ibytes")
                ob_idx = tail_cols.index("Obytes")
            continue
        if len(parts) < 3 + len(tail_cols):
            continue
        name = parts[0]
        if not name.startswith("en") or _should_skip_iface(name):
            continue
        tail = parts[-len(tail_cols):]
        ib_s, ob_s = tail[ib_idx], tail[ob_idx]
        if not (ib_s.isdigit() and ob_s.isdigit()):
            continue
        is_link = parts[2].startswith("<Link#")
        if name not in seen_link:
            if is_link:
                counters[name] = (int(ib_s), int(ob_s))
                seen_link.add(name)
            elif name not in counters:
                counters[name] = (int(ib_s), int(ob_s))
    return counters


def _read_iface_counters_windows():
    ps_cmd = (
        "@(Get-NetAdapter -Physical -ErrorAction SilentlyContinue | "
        "Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes) | "
        "ConvertTo-Json -Compress"
    )
    res = _run(
        ["powershell", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps_cmd],
        timeout=CMD_TIMEOUT,
    )
    if res.returncode != 0:
        raise RuntimeError(res.stderr.strip() or f"powershell exited {res.returncode}")
    raw_text = res.stdout.strip()
    if not raw_text:
        return {}
    parsed = json.loads(raw_text)
    if isinstance(parsed, dict):
        parsed = [parsed]
    counters = {}
    for item in parsed:
        if not isinstance(item, dict):
            continue
        name = (item.get("Name") or "").strip()
        if _should_skip_iface(name):
            continue
        rx_b = max(0, int(item.get("ReceivedBytes") or 0))
        tx_b = max(0, int(item.get("SentBytes") or 0))
        counters[name] = (rx_b, tx_b)
    return counters


def collect_network(cache_dir, errors):
    today_date = datetime.now(timezone.utc).astimezone().date()
    today_str = today_date.isoformat()
    cutoff_date = (today_date - timedelta(days=NETWORK_RETENTION_DAYS - 1)).isoformat()

    if IS_LINUX:
        vnstat_bin = shutil.which("vnstat")
        if vnstat_bin:
            try:
                return _collect_network_vnstat(vnstat_bin, cutoff_date)
            except Exception:
                pass

    try:
        if IS_WINDOWS:
            current = _read_iface_counters_windows()
        elif IS_MACOS:
            current = _read_iface_counters_macos()
        else:
            current = _read_iface_counters_linux()
    except Exception as exc:
        errors.append(_short_err("network", exc))
        return None

    cache_path = cache_dir / "network-cache.json"
    raw_cache = _read_cache(cache_path)
    now_iso = _now_iso()

    if (
        not isinstance(raw_cache, dict)
        or not isinstance(raw_cache.get("last"), dict)
    ):
        since = now_iso
        resets = 0
        last = {k: {"rx_b": rx, "tx_b": tx} for k, (rx, tx) in current.items()}
        days_map = {today_str: {"rx_b": 0, "tx_b": 0}}
    else:
        since = raw_cache.get("since") or now_iso
        resets = int(raw_cache.get("resets") or 0)
        prev_last = raw_cache.get("last") or {}
        raw_days = raw_cache.get("days") if isinstance(raw_cache.get("days"), dict) else {}

        days_map = {}
        for d_str, vals in raw_days.items():
            if isinstance(d_str, str) and d_str >= cutoff_date and isinstance(vals, dict):
                days_map[d_str] = {
                    "rx_b": max(0, int(vals.get("rx_b") or 0)),
                    "tx_b": max(0, int(vals.get("tx_b") or 0)),
                }
        if today_str not in days_map:
            days_map[today_str] = {"rx_b": 0, "tx_b": 0}

        new_last = {}
        for k, v in prev_last.items():
            if isinstance(k, str) and isinstance(v, dict) and not _should_skip_iface(k):
                new_last[k] = {
                    "rx_b": max(0, int(v.get("rx_b") or 0)),
                    "tx_b": max(0, int(v.get("tx_b") or 0)),
                }

        for iface, (rx, tx) in current.items():
            old = prev_last.get(iface)
            if isinstance(old, dict):
                old_rx = max(0, int(old.get("rx_b") or 0))
                old_tx = max(0, int(old.get("tx_b") or 0))
                if rx < old_rx or tx < old_tx:
                    resets += 1
                d_rx = rx if rx < old_rx else (rx - old_rx)
                d_tx = tx if tx < old_tx else (tx - old_tx)
                days_map[today_str]["rx_b"] += d_rx
                days_map[today_str]["tx_b"] += d_tx
            new_last[iface] = {"rx_b": rx, "tx_b": tx}

        last = new_last

    _write_json_atomic(
        cache_path,
        {
            "version": 1,
            "since": since,
            "resets": resets,
            "last": last,
            "days": days_map,
        },
    )

    days = [
        {"date": d, "rx_b": v["rx_b"], "tx_b": v["tx_b"]}
        for d, v in sorted(days_map.items())
    ]
    return {
        "source": "counters",
        "ifaces": sorted(current.keys()),
        "days": days,
        "since": since,
        "resets": resets,
    }


# ---------------------------------------------------------------------------
# Remote machines (via hc machine ls / hc exec)
# ---------------------------------------------------------------------------

REMOTE_SHELL_SCRIPT = (
    "ss -tlnpH 2>/dev/null || ss -tlnH 2>&1; "
    "rc_ss=$?; echo ''; echo '===HC_SS_RC:'\"$rc_ss\"'==='; "
    "echo '===HC_PS==='; "
    "docker ps --format '{{json .}}' 2>&1; "
    "rc_ps=$?; echo ''; echo '===HC_PS_RC:'\"$rc_ps\"'==='; "
    "echo '===HC_STATS==='; "
    "if [ \"$rc_ps\" -eq 0 ]; then "
    "docker stats --no-stream --format '{{json .}}' 2>&1; rc_st=$?; "
    "else rc_st=\"$rc_ps\"; fi; "
    "echo ''; echo '===HC_STATS_RC:'\"$rc_st\"'==='"
)


def _find_hc():
    path = shutil.which("hc")
    if path:
        return path
    if IS_WINDOWS:
        local_app = os.environ.get("LOCALAPPDATA") or os.path.join(
            os.path.expanduser("~"), "AppData", "Local"
        )
        candidate = os.path.join(local_app, "Programs", "herdr-core", "hc.exe")
        if os.path.isfile(candidate):
            return candidate
    else:
        # GUI-launched apps on macOS get a minimal PATH without ~/.local/bin.
        candidate = os.path.join(os.path.expanduser("~"), ".local", "bin", "hc")
        if os.path.isfile(candidate):
            return candidate
    return None


def _parse_rc_marker(line, prefix):
    if line.startswith(prefix) and line.endswith("==="):
        val = line[len(prefix):-3].strip()
        if val.lstrip("-").isdigit():
            return int(val)
    return None


def _parse_remote_exec_output(stdout):
    section = "ss"
    buckets = {"ss": [], "docker_ps": [], "docker_stats": []}
    rcs = {"ss": None, "docker_ps": None, "docker_stats": None}

    for raw_line in (stdout or "").splitlines():
        line = raw_line.strip("\r")
        if line == "===HC_PS===":
            section = "docker_ps"
            continue
        if line == "===HC_STATS===":
            section = "docker_stats"
            continue
        rc = _parse_rc_marker(line, "===HC_SS_RC:")
        if rc is not None:
            rcs["ss"] = rc
            continue
        rc = _parse_rc_marker(line, "===HC_PS_RC:")
        if rc is not None:
            rcs["docker_ps"] = rc
            continue
        rc = _parse_rc_marker(line, "===HC_STATS_RC:")
        if rc is not None:
            rcs["docker_stats"] = rc
            continue
        buckets[section].append(line)

    ss_rows = []
    ss_bytes = 0
    for line in buckets["ss"]:
        parts = line.split(maxsplit=5)
        if len(parts) < 5 or parts[0] != "LISTEN" or not (parts[1].isdigit() and parts[2].isdigit()):
            continue
        addr, sep, port = parts[3].rpartition(":")
        if not sep or _serve_port(port) is None or not re.fullmatch(r"[a-zA-Z0-9_.:%*\[\]-]{1,200}", addr):
            continue
        row = f"LISTEN 0 0 {addr}:{port} *:*"
        match = SS_PROC_RE.search(parts[5]) if len(parts) > 5 else None
        if match and re.fullmatch(r"[\w .+-]{1,128}", match[1]):
            row += f' users:(("{match[1]}",pid={match[2][:12]}))'
        ss_bytes += len(row.encode("utf-8")) + 1
        if ss_bytes > MAX_PROBE_BYTES:
            break
        ss_rows.append(row)
    notes = []
    ps = _clean_docker_output(buckets["docker_ps"], DOCKER_PS_FIELDS, notes) if rcs["docker_ps"] == 0 else ""
    stats = _clean_docker_output(buckets["docker_stats"], DOCKER_STATS_FIELDS, notes) if rcs["docker_stats"] == 0 else ""
    return {
        "ss": "\n".join(ss_rows),
        "ss_rc": rcs["ss"],
        "docker_ps": ps,
        "docker_ps_rc": rcs["docker_ps"],
        "docker_stats": stats,
        "docker_stats_rc": rcs["docker_stats"],
        "error": None,
    }


def _collect_one_remote(hc_bin, name):
    cmd = [hc_bin, "exec", "--on", name, "--", "sh", "-c", REMOTE_SHELL_SCRIPT]
    res = _run(cmd, timeout=CMD_TIMEOUT)
    if res.returncode != 0:
        if "cannot start sh" in res.stderr:
            return None
        if not (res.stdout or "").strip():
            raise RuntimeError(f"hc exec exited {res.returncode}")
    return _parse_remote_exec_output(res.stdout)


def collect_remote(errors):
    hc_bin = _find_hc()
    if not hc_bin:
        errors.append("remote: hc command not found")
        return None
    try:
        res = _run([hc_bin, "machine", "ls", "--json"], timeout=CMD_TIMEOUT)
        if res.returncode != 0:
            errors.append(f"remote: hc machine ls exited {res.returncode}")
            return None
        raw = json.loads(res.stdout or "{}")
    except Exception as exc:
        errors.append(_short_err("remote", exc))
        return None

    machines = raw.get("machines") if isinstance(raw, dict) else None
    if not isinstance(machines, list):
        return {}

    targets = []
    for m in machines:
        if not isinstance(m, dict):
            continue
        name = (m.get("name") or "").strip()
        if not name or m.get("temporary"):
            continue
        if m.get("state") == "connected":
            targets.append(name)

    if not targets:
        return {}

    out = {}
    with ThreadPoolExecutor(max_workers=min(4, len(targets))) as pool:
        future_map = {pool.submit(_collect_one_remote, hc_bin, name): name for name in targets}
        for fut in as_completed(future_map):
            name = future_map[fut]
            try:
                result = fut.result()
                if result is not None:
                    out[name] = result
            except Exception as exc:
                errors.append(_short_err("remote probe", exc))
                out[name] = {
                    "ss": "",
                    "ss_rc": None,
                    "docker_ps": "",
                    "docker_ps_rc": None,
                    "docker_stats": "",
                    "docker_stats_rc": None,
                    "error": _short_err("unreachable", exc),
                }
    return out


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

def _clean_docker_output(lines, fields, notes):
    records = []
    size = 0
    for line in lines:
        try:
            raw = json.loads(line)
        except (ValueError, RecursionError):
            continue
        if not isinstance(raw, dict) or not any(isinstance(raw.get(k), str) and raw[k]
                                                  for k in ("ID", "Name", "Names", "Container")):
            continue
        row = {key: raw[key][:4096] for key in fields if isinstance(raw.get(key), str)}
        encoded = json.dumps(row, separators=(",", ":"))
        size += len(encoded) + 1
        if size > MAX_PROBE_BYTES:
            notes.append("docker: record output limit reached; results may be partial")
            break
        records.append(encoded)
    return "\n".join(records)


def collect_docker(errors, notes):
    docker_bin = shutil.which("docker")
    if not docker_bin:
        errors.append("docker: command not found")
        return None
    result = {}
    for action, args, fields in (("ps", [], DOCKER_PS_FIELDS),
                                 ("stats", ["--no-stream"], DOCKER_STATS_FIELDS)):
        key = f"docker_{action}"
        try:
            res = _run([docker_bin, action, *args, "--format", "{{json .}}"])
        except (OSError, subprocess.SubprocessError) as exc:
            errors.append(_short_err(f"docker {action}", exc))
            return result or None
        result[key + "_rc"] = res.returncode
        if res.returncode != 0:
            errors.append(f"docker {action}: exited {res.returncode}")
            break
        result[key] = _clean_docker_output(iter(res.stdout.splitlines()), fields, notes)
        if action == "ps" and not result[key]:
            break
    return result


def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    parser = argparse.ArgumentParser(description="Herdr Control system and agent collector")
    parser.add_argument("--light", action="store_true", help="Collect only system, ports, and network")
    parser.add_argument("--remote", action="store_true", help="Collect host metrics for a Herdr peer")
    parser.add_argument("--local-limits", action="store_true", help="Read only local quota files and caches")
    parser.add_argument("--limits", action="store_true", help="Ask the programs for their limits now, and nothing else")
    parser.add_argument("--agy-version", action="store_true", help="Print Antigravity's version without starting it")
    args = parser.parse_args()

    if args.agy_version:
        version = _agy_version(_find_program("agy") or "")
        if version:
            print(".".join(map(str, version)))
        return 0 if version else 1

    # A run that hangs ends itself; on Windows its job objects end the programs it asked.
    watchdog = Timer(RUN_DEADLINE, os._exit, (1,))
    watchdog.daemon = True
    watchdog.start()

    errors, notes = [], []
    cache_dir = _get_cache_dir()

    if args.local_limits:
        now = time.time()
        limits = {}
        for provider in ASK_PROGRAMS:
            try:
                limits[provider] = _program_limits(provider, cache_dir, now, errors, notes, Path.home(),
                                                   False, log_only=True)
            except Exception as exc:
                errors.append(f"limits.{provider}: {type(exc).__name__}")
        print(json.dumps({"version": 1, "limits": limits, "errors": errors, "notes": notes}))
        return 0

    if args.limits:
        out = {
            "version": 1,
            "generated_at": _now_iso(),
            "limits": collect_limits(cache_dir, errors, notes=notes, fresh=True),
            "installed": collect_installed(errors),
            "errors": errors,
            "notes": notes,
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        return 0

    system_data = collect_system(errors)

    if args.remote:
        ts_bin = _find_tailscale()
        serve, funnel_ports = _collect_serve(ts_bin, errors) if ts_bin else ([], [])
        out = {
            "version": 1,
            "generated_at": _now_iso(),
            "system": system_data,
            "ports": collect_ports({"serve": serve, "funnel_ports": funnel_ports}, errors),
            "docker": collect_docker(errors, notes),
            "network": collect_network(cache_dir, errors),
            "errors": errors,
            "notes": notes,
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        return 0

    if args.light:
        ports_data = collect_ports(None, errors)
        network_data = collect_network(cache_dir, errors)
        out = {
            "version": 1,
            "generated_at": _now_iso(),
            "system": system_data,
            "tailscale": None,
            "ports": ports_data,
            "usage": None,
            "live": [],
            "network": network_data,
            "limits": dict.fromkeys(LIMIT_PROVIDERS),
            "installed": None,
            "remote": None,
            "errors": errors,
            "notes": notes,
        }
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        return 0

    tailscale_raw = collect_tailscale(errors)
    ports_data = collect_ports(tailscale_raw, errors)
    if isinstance(tailscale_raw, dict):
        tailscale_raw.pop("_self_ips", None)

    live_data = []
    usage_data = collect_usage(cache_dir, errors, live_out=live_data, notes=notes)
    network_data = collect_network(cache_dir, errors)
    limits_data = collect_limits(cache_dir, errors, notes=notes)
    installed_data = collect_installed(errors)
    remote_data = collect_remote(errors)

    out = {
        "version": 1,
        "generated_at": _now_iso(),
        "system": system_data,
        "tailscale": tailscale_raw,
        "ssh_hosts": collect_ssh_hosts(),
        "ports": ports_data,
        "usage": usage_data,
        "live": live_data,
        "network": network_data,
        "limits": limits_data,
        "installed": installed_data,
        "remote": remote_data,
        "errors": errors,
        "notes": notes,
    }
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
