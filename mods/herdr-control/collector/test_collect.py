"""Collector regression tests. Run with python -m unittest discover -s mod/collector."""

import ast
from contextlib import closing, redirect_stdout
from datetime import datetime, timezone
from io import StringIO
import json
import os
from pathlib import Path
import runpy
import sqlite3
import stat
import subprocess
import sys
import time
from tempfile import TemporaryDirectory
from types import ModuleType
import unittest
from unittest.mock import Mock, patch
import urllib.error

import collect


def varint(value):
    out = bytearray()
    while value >= 128:
        out.append((value & 127) | 128)
        value >>= 7
    out.append(value)
    return bytes(out)


def integer(field, value):
    return varint(field << 3) + varint(value)


def message(field, body):
    return varint((field << 3) | 2) + varint(len(body)) + body


def metadata(cache=True):
    tokens = integer(1, 1320) + integer(2, 2615) + integer(3, 403)
    if cache:
        tokens += integer(5, 6981)
    context = message(10, integer(1, 13432) + integer(4, 256000))
    return message(1, message(4, tokens) + message(9, context))


class CollectorTests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory(dir=Path(__file__).resolve().parent)
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.cache = self.home / "cache"
        self.now = 1795197207
        # Keep tests deterministic even when the developer machine exports the key.
        saved_key = os.environ.pop("OPENCODE_GO_API_KEY", None)
        if saved_key is not None:
            self.addCleanup(os.environ.__setitem__, "OPENCODE_GO_API_KEY", saved_key)
        for name in (
            "HERDR_CONTROL_OPENCODE_KEY_LOOKUP",
            "HERDR_CONTROL_CLAUDE_PROBE",
            "HERDR_CONTROL_CODEX_PROBE",
            "HERDR_CONTROL_AGY_PROBE",
            "XDG_DATA_HOME",
            "OPENCODE_DB",
            "APPDATA",
            "LOCALAPPDATA",
        ):
            saved = os.environ.pop(name, None)
            if saved is not None:
                self.addCleanup(os.environ.__setitem__, name, saved)
        # Never let an installed program run during the suite.
        # Individual tests opt in by patching this lookup.
        self._program_lookup = patch.object(collect, "_find_program", return_value=None)
        self._program_lookup.start()
        self.addCleanup(self._program_lookup.stop)

    def test_ssh_config_hosts_collect_only_literal_aliases(self):
        config = self.home / ".ssh" / "config"
        config.parent.mkdir(parents=True)
        config.write_text("Host *\n  HostName ignored.example\nHost windows desktop\n HostName workstation-01.tailnet.ts.net\nHost 100.64.0.8\n HostName 100.64.0.8\n", encoding="utf-8")
        self.assertEqual(collect.collect_ssh_hosts(self.home), [
            {"alias": "windows", "hostname": "workstation-01.tailnet.ts.net"},
            {"alias": "desktop", "hostname": "workstation-01.tailnet.ts.net"},
            {"alias": "100.64.0.8", "hostname": "100.64.0.8"},
        ])

    def write_json(self, relative_path, data):
        path = self.home / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def test_cache_write_is_private_and_replaces_atomically(self):
        path = self.cache / "usage-cache.json"
        self.assertTrue(collect._write_json_atomic(path, {"first": 1}))
        self.assertTrue(collect._write_json_atomic(path, {"second": 2}))
        self.assertEqual(collect._read_cache(path), {"second": 2})
        self.assertEqual(list(self.cache.iterdir()), [path])
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(self.cache.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.cache.chmod(0o755)
            self.assertEqual(collect._read_cache(path), {"second": 2})
            self.assertEqual(stat.S_IMODE(self.cache.stat().st_mode), 0o700)
            with patch.object(collect.os, "geteuid", return_value=self.cache.stat().st_uid + 1):
                self.assertFalse(collect._write_json_atomic(path, {}))

    @unittest.skipIf(os.name == "nt", "symlinks may require Windows privileges")
    def test_cache_refuses_linked_directory_and_target(self):
        victim = self.write_json("elsewhere/usage-cache.json", {"keep": True})
        self.cache.symlink_to(victim.parent, target_is_directory=True)
        linked = self.cache / victim.name
        self.assertFalse(collect._write_json_atomic(linked, {}))
        self.assertIsNone(collect._read_cache(linked))
        self.cache.unlink()
        self.cache.mkdir()
        linked.symlink_to(victim)
        self.assertFalse(collect._write_json_atomic(linked, {}))
        self.assertIsNone(collect._read_cache(linked))
        self.assertTrue(linked.is_symlink())
        self.assertEqual(json.loads(victim.read_bytes()), {"keep": True})

        # The old predictable temporary filename is ignored.
        linked.unlink()
        (self.cache / (victim.name + ".tmp")).symlink_to(victim)
        self.assertTrue(collect._write_json_atomic(linked, {"safe": True}))
        self.assertEqual(json.loads(victim.read_bytes()), {"keep": True})

    @unittest.skipIf(os.name == "nt", "symlinks may require Windows privileges")
    def test_linked_agent_root_and_fixed_inputs_are_skipped(self):
        root = self.home / ".claude"
        root.mkdir()
        target = self.write_json("elsewhere/session.jsonl", {})
        (root / "projects").symlink_to(target.parent, target_is_directory=True)
        budget = collect._ScanBudget("claude", [])
        self.assertEqual(list(collect._iter_recent_files(root / "projects", ".jsonl", 0, budget)), [])
        limits = self.write_json("elsewhere/limits.json", {"at": self.now})
        (root / "limits.json").symlink_to(limits)
        self.assertIsNone(collect._fresh_limits_file(root / "limits.json", self.now, 3600))
        with self.assertRaises(OSError):
            collect._open_input(root / "projects" / target.name)

    def test_remote_profile_only_invokes_host_collectors(self):
        data = self.run_remote_profile(collect)
        self.assertEqual(
            set(data), {"version", "generated_at", "system", "ports", "docker", "network", "errors", "notes"},
        )
        self.assertEqual(data["system"], {"hostname": "peer"})
        self.assertIsNone(data["docker"])
        self.assertEqual(data["notes"], [])

    def run_remote_profile(self, collector):
        stream = StringIO()
        with patch.object(sys, "argv", ["collect.py", "--remote"]), redirect_stdout(stream), \
                patch.object(collector, "_now_iso", return_value="2026-11-20T12:00:00Z"), \
                patch.object(collector, "_get_cache_dir", return_value=self.cache), \
                patch.object(collector, "collect_system", return_value={"hostname": "peer"}), \
                patch.object(collector, "_find_tailscale", return_value="tailscale"), \
                patch.object(collector, "_run", return_value=subprocess.CompletedProcess([], 0, "{}", "")) as run, \
                patch.object(collector, "collect_ports", return_value=[]), \
                patch.object(collector, "collect_docker", return_value=None), \
                patch.object(collector, "collect_network", return_value=None), \
                patch.object(collector, "collect_tailscale", side_effect=AssertionError), \
                patch.object(collector, "collect_usage", side_effect=AssertionError), \
                patch.object(collector, "collect_limits", side_effect=AssertionError), \
                patch.object(collector, "collect_installed", side_effect=AssertionError), \
                patch.object(collector, "collect_remote", side_effect=AssertionError):
            self.assertEqual(collector.main(), 0)
        run.assert_called_once_with(["tailscale", "serve", "status", "--json"], timeout=collector.CMD_TIMEOUT)
        return json.loads(stream.getvalue())

    def test_cpu_percent_uses_counter_deltas(self):
        before = (1000, 900)
        self.assertEqual(collect._cpu_percent(before, (1100, 996)), 4.0)
        self.assertEqual(collect._cpu_percent(before, (1000, 900)), 0.0)
        self.assertEqual(collect._cpu_percent(before, (50, 10)), 0.0)
        self.assertEqual(collect._cpu_percent(before, (1100, 1005)), 0.0)
        self.assertEqual(collect._cpu_percent(before, (1100, 895)), 100.0)

    def test_used_memory_subtracts_available_bytes(self):
        gib = 1024 ** 3
        self.assertEqual(collect._used_memory(32 * gib, 24 * gib), 8 * gib)
        self.assertEqual(collect._used_memory(32 * gib, 33 * gib), 0)

    def test_proc_stat_ignores_guest_fields_and_counts_io_wait_as_idle(self):
        before = collect._parse_proc_stat("cpu 100 20 30 500 10 4 5 6 90 15\n")
        after = collect._parse_proc_stat("cpu 115 23 34 530 15 4 6 8 104 17\n")
        self.assertEqual(before, (675, 510))
        self.assertEqual(collect._cpu_percent(before, after), 41.7)
        self.assertEqual(collect._parse_proc_stat("cpu 1 2 3 4"), (10, 4))
        with self.assertRaises(ValueError):
            collect._parse_proc_stat("cpu0 1 2 3 4")

    def test_vm_stat_counts_active_wired_and_compressor_pages(self):
        report = (
            "Mach Virtual Memory Statistics: (page size of 16384 bytes)\n"
            "Pages free: 100.\n"
            "Pages active: 200.\n"
            "Pages inactive: 300.\n"
            "Pages speculative: 400.\n"
            "Pages wired down: 500.\n"
            "Pages stored in compressor: 600.\n"
            "Pages occupied by compressor: 70.\n"
        )
        self.assertEqual(collect._parse_vm_stat(report), 770 * 16384)

    def test_command_caps_combined_output(self):
        with patch.object(collect, "MAX_COMMAND_BYTES", 64):
            result = collect._run([sys.executable, "-I", "-c", "import sys;print('ok');print('err',file=sys.stderr)"])
            self.assertEqual((result.returncode, result.stdout.strip(), result.stderr.strip()), (0, "ok", "err"))
            with self.assertRaises(collect._CommandOutputLimit):
                collect._run([sys.executable, "-I", "-c", "import os;os.write(1,b'a'*48);os.write(2,b'b'*48)"])
        with self.assertRaises(subprocess.TimeoutExpired):
            collect._run([sys.executable, "-I", "-c", "import time;time.sleep(30)"], timeout=0.2)

    def claude_line(self, tokens, timestamp="2026-11-20T12:00:00Z"):
        return json.dumps({
            "type": "assistant", "timestamp": timestamp,
            "message": {"model": "claude", "usage": {"input_tokens": tokens}},
        }).encode() + b"\n"

    def test_claude_counts_lines_beyond_the_old_cap(self):
        path = self.home / "long.jsonl"
        path.write_bytes(self.claude_line(3) * 20_001 + self.claude_line(8))
        cache, errors, notes = {}, [], []
        rows = collect._collect_jsonl_provider(
            self.home, "claude", collect._parse_claude_file, cache, 0, "", errors, notes,
        )
        self.assertEqual(sum(row["input"] for row in rows), 60_011)
        self.assertEqual(errors, [])
        self.assertEqual(notes, [])
        self.assertEqual(len(cache), 1)

    def test_deepseek_claude_transcripts_are_reported_as_opencode(self):
        path = self.home / ".claude" / "projects" / "go" / "session.jsonl"
        path.parent.mkdir(parents=True)
        timestamp = datetime.now(timezone.utc).isoformat()

        def line(model, tokens, event_id):
            return json.dumps({
                "type": "assistant", "timestamp": timestamp, "requestId": event_id,
                "message": {
                    "id": event_id, "model": model,
                    "usage": {"input_tokens": tokens, "output_tokens": tokens},
                },
            }).encode() + b"\n"

        path.write_bytes(line("deepseek-v4.1-flash", 7, "go") + line("claude-sonnet-4-6", 5, "cc"))

        # A cache written under the previous provider mapping must be ignored.
        st = path.stat()
        stale_key = collect._cache_key("claude", path)
        self.assertTrue(collect._write_json_atomic(self.cache / "usage-cache.json", {
            "version": collect.USAGE_CACHE_VERSION - 1,
            "files": {stale_key: {"stamp": [st.st_size, st.st_mtime_ns], "rows": [
                {
                    "date": collect._parse_iso_to_epoch(timestamp)[1], "provider": "claude",
                    "model": "deepseek-v4.1-flash", "input": 7,
                },
            ]}},
        }))

        errors = []
        with patch.object(collect.Path, "home", return_value=self.home):
            days = collect.collect_usage(self.cache, errors)["days"]
        self.assertEqual(errors, [])
        by_provider = {row["provider"]: row for row in days}
        self.assertEqual(set(by_provider), {"claude", "opencode"})
        self.assertEqual(by_provider["opencode"]["model"], "deepseek-v4.1-flash")
        self.assertEqual(by_provider["opencode"]["input"], 7)
        self.assertEqual(by_provider["claude"]["model"], "claude-sonnet-4-6")
        self.assertEqual(by_provider["claude"]["input"], 5)
        self.assertFalse(any(
            row["provider"] == "claude" and row["model"].lower().startswith("deepseek")
            for row in days
        ))
        self.assertEqual(
            collect._read_cache(self.cache / "usage-cache.json")["version"],
            collect.USAGE_CACHE_VERSION,
        )

    def test_usage_rebuilds_a_p6_cache_even_when_the_source_file_is_unchanged(self):
        path = self.home / ".claude" / "projects" / "old-cache.jsonl"
        path.parent.mkdir(parents=True)
        timestamp = datetime.now(timezone.utc).isoformat()
        day = collect._parse_iso_to_epoch(timestamp)[1]
        path.write_bytes(self.claude_line(3, timestamp) + self.claude_line(5, timestamp))
        st = path.stat()
        key = collect._cache_key("claude", path)
        cache_path = self.cache / "usage-cache.json"
        self.assertTrue(collect._write_json_atomic(cache_path, {"version": 2, "files": {
            key: {"size": st.st_size, "mtime_ns": st.st_mtime_ns, "rows": [
                {"date": day, "provider": "claude", "input": 3},
            ]},
        }}))
        errors = []
        with patch.object(collect.Path, "home", return_value=self.home):
            self.assertEqual(collect.collect_usage(self.cache, errors)["days"][0]["input"], 8)
        self.assertEqual(errors, [])
        self.assertEqual(collect._read_cache(cache_path)["version"], collect.USAGE_CACHE_VERSION)

    def test_usage_recovers_lines_skipped_by_the_old_byte_limit(self):
        path = self.home / ".claude" / "projects" / "large.jsonl"
        path.parent.mkdir(parents=True)
        timestamp = datetime.now(timezone.utc).isoformat()
        line = json.loads(self.claude_line(8, timestamp))
        line["attachment"] = "A" * (1024 ** 2)
        path.write_text(json.dumps(line) + "\n", encoding="utf-8")
        st = path.stat()
        key = collect._cache_key("claude", path)
        cache_path = self.cache / "usage-cache.json"
        self.assertTrue(collect._write_json_atomic(cache_path, {"version": 3, "files": {
            key: {"stamp": [st.st_size, st.st_mtime_ns], "rows": [], "skipped": 1},
        }}))
        errors, notes = [], []
        with patch.object(collect.Path, "home", return_value=self.home):
            self.assertEqual(collect.collect_usage(self.cache, errors, notes=notes)["days"][0]["input"], 8)
        self.assertEqual((errors, notes), ([], []))

    def test_claude_budget_retries_interrupted_file_and_counts_all_complete_files(self):
        first, second, third = (self.home / f"{name}.jsonl" for name in ("a", "b", "c"))
        first.write_bytes(self.claude_line(3))
        second.write_bytes(self.claude_line(5) * 2)
        third.write_bytes(self.claude_line(7) * 3)
        cache, errors, notes = {}, [], []
        log_lines = collect._ScanBudget.log_lines

        def interrupt_after_one_line(budget, path):
            lines = log_lines(budget, path)
            try:
                yield next(lines)
                budget.deadline = 0
                yield from lines
            finally:
                lines.close()

        def parse(path, cutoff_date, budget):
            if Path(path) == second:
                with patch.object(collect._ScanBudget, "log_lines", interrupt_after_one_line):
                    return collect._parse_claude_file(path, cutoff_date, budget)
            return collect._parse_claude_file(path, cutoff_date, budget)

        def run(parser):
            return collect._collect_jsonl_provider(self.home, "claude", parser, cache, 0, "", errors, notes)

        self.assertEqual(sum(row["input"] for row in run(parse)), 3)
        self.assertEqual(set(cache), {collect._cache_key("claude", first)})
        self.assertEqual(notes, ["claude: 2 files pending"])
        self.assertEqual(errors, [])

        notes.clear()
        with patch.object(collect, "_parse_claude_file", wraps=collect._parse_claude_file) as parser:
            self.assertEqual(sum(row["input"] for row in run(parser)), 34)
            self.assertEqual([Path(call.args[0]) for call in parser.call_args_list], [second, third])
        self.assertEqual(errors, [])
        self.assertEqual(notes, [])
        self.assertEqual(len(cache), 3)

        with patch.object(collect._ScanBudget, "expired", return_value=True):
            self.assertEqual(sum(row["input"] for row in run(parse)), 34)
        self.assertEqual(errors, [])
        self.assertEqual(notes, [])

    def test_jsonl_oversized_lines_are_counted_and_skipped_without_losing_following_rows(self):
        path = self.home / "test.jsonl"
        path.write_bytes(self.claude_line(3) + b"a" * 700 + b"\n" + self.claude_line(5))
        errors, notes, cache = [], [], {}
        with patch.object(collect, "MAX_LOG_LINE_BYTES", 256):
            for _ in range(2):
                notes.clear()
                rows = collect._collect_jsonl_provider(
                    self.home, "claude", collect._parse_claude_file, cache, 0, "", errors, notes,
                )
                self.assertEqual(sum(row["input"] for row in rows), 8)
                self.assertEqual(notes, ["claude: 1 oversized log line skipped"])
                self.assertEqual(errors, [])

    def test_agy_reads_more_than_the_old_database_cap(self):
        root = self.home / "agy"
        conv = root / "conversations"
        conv.mkdir(parents=True)
        for n in range(65):
            (conv / f"{n}.db").touch()
        cache, errors, notes = {}, [], []
        with patch.object(collect, "_read_agy_db", return_value=[{"input": 1}]) as read:
            rows, _ = collect._collect_antigravity_sessions(root, cache, 0, "", self.now, errors, notes)
        self.assertEqual(read.call_count, 65)
        self.assertEqual(rows, [{"input": 1, "project": ""}] * 65)
        self.assertEqual(len(cache), 65)
        self.assertEqual(errors, [])
        self.assertEqual(notes, [])

    def test_agy_skips_oversized_blob_and_retries_interrupted_db(self):
        root = self.home / "agy"
        db = root / "conversations" / "usage.db"
        db.parent.mkdir(parents=True)
        with closing(sqlite3.connect(db)) as conn:
            conn.execute("CREATE TABLE gen_metadata (data BLOB)")
            conn.executemany("INSERT INTO gen_metadata VALUES (?)", [
                (metadata(),), (bytes(1024),), (None,), (metadata(),),
            ])
            conn.commit()
        cache, errors, notes = {}, [], []
        args = (root, cache, 0, "", self.now, errors, notes)
        read_db = collect._read_agy_db

        def interrupt(path, date, budget):
            decode = collect._decode_agy_metadata

            def decode_one(blob):
                budget.deadline = 0
                return decode(blob)

            with patch.object(collect, "_decode_agy_metadata", side_effect=decode_one):
                return read_db(path, date, budget)

        with patch.object(collect, "MAX_LOG_LINE_BYTES", 256):
            with patch.object(collect, "_read_agy_db", side_effect=interrupt):
                rows, _ = collect._collect_antigravity_sessions(*args)
            self.assertEqual(rows, [])
            self.assertEqual(cache, {})
            self.assertEqual(notes, ["antigravity: 1 files pending"])
            self.assertEqual(errors, [])

            for _ in range(2):
                notes.clear()
                rows, _ = collect._collect_antigravity_sessions(*args)
                self.assertEqual(rows[0]["input"], 5230)
                self.assertEqual(notes, ["antigravity: 1 oversized SQLite record skipped"])
                self.assertEqual(errors, [])

    def test_serve_allowlist_excludes_text_paths_and_diagnostics(self):
        data = {
            "TCP": {"443": {"HTTPS": True}, "1234": {"TCPForward": "[::1]:8080"},
                    "5555": {"TCPForward": "invalid"}, "99999": {"HTTP": True}},
            "Web": {"host.ts.net:443": {"Handlers": {
                "/text": {"Text": "private response"},
                "/files": {"Path": "/private/files"},
                "/proxy": {"Proxy": "https://backend:8443/private?token=hidden"},
            }}},
            "AllowFunnel": {"host.ts.net:443": True},
        }
        errors = []
        with patch.object(collect, "_run", return_value=subprocess.CompletedProcess([], 0, json.dumps(data), "")):
            routes, funnel = collect._collect_serve("tailscale", errors)
        self.assertEqual(routes, [
            {"port": 1234, "proto": "tcp", "target": "[::1]:8080"},
            {"port": 5555, "proto": "tcp", "target": ""},
            {"port": 443, "proto": "https", "target": ""},
            {"port": 443, "proto": "https", "target": "backend:8443"},
        ])
        self.assertEqual(funnel, [443])
        with patch.object(collect, "_run", return_value=subprocess.CompletedProcess([], 1, "", "private diagnostic")):
            self.assertEqual(collect._collect_serve("tailscale", errors), ([], []))
        self.assertEqual(errors, ["tailscale serve: exited 1"])
        self.assertLessEqual(len(collect._short_err("x" * 500, RuntimeError("private diagnostic"))), 200)

    def test_bootstrap_requires_isolation_and_preserves_arguments(self):
        source = Path(collect.__file__).resolve()
        pack = runpy.run_path(str(source.parents[3] / "scripts" / "pack-collector.py"))
        build = pack["build_bootstrap"]
        boot = build(b"import sys; print(sys.argv[1])")
        result = subprocess.run([sys.executable, "-I", "-c", boot, "--remote"],
                                cwd=self.home, capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "--remote")
        result = subprocess.run([sys.executable, "-c", boot], cwd=self.home, capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("requires python -I", result.stderr)
        raw = source.read_bytes()
        ast.parse(raw, feature_version=(3, 9))
        boot = build(raw)
        ast.parse(boot, feature_version=(3, 9))
        self.assertLess(len(boot), 26_000)
        result = subprocess.run([sys.executable, "-I", "-c", boot, "--help"],
                                cwd=self.home, capture_output=True, text=True, check=True)
        self.assertIn("--remote", result.stdout)

    def test_minified_source_compiles_and_preserves_remote_profile(self):
        source = Path(collect.__file__).resolve()
        pack = runpy.run_path(str(source.parents[3] / "scripts" / "pack-collector.py"))
        minified = pack["minify_source"](source.read_bytes())
        ast.parse(minified, feature_version=(3, 9))
        collector = ModuleType("minified_collect")
        exec(compile(minified, "collect.py", "exec"), vars(collector))
        self.assertIsNone(collector.__doc__)
        self.assertIsNone(collector._run.__doc__)
        self.assertEqual(self.run_remote_profile(collector), self.run_remote_profile(collect))

    def test_protobuf_fields_and_missing_cache(self):
        self.assertEqual(collect._decode_agy_metadata(metadata()), {
            "model": 1320,
            "input": 2615,
            "output": 403,
            "cache_read": 6981,
            "context_tokens": 13432,
            "context_window": 256000,
        })
        self.assertNotIn("cache_read", collect._decode_agy_metadata(metadata(cache=False)))
        self.assertEqual(collect._decode_agy_metadata(b"\x0a\xff"), {})
        broken_child = message(1, message(4, b"\x80") + message(9, message(10, integer(1, 13432))))
        self.assertEqual(collect._decode_agy_metadata(broken_child), {"context_tokens": 13432})

    def test_agy_db_uses_mtime_day_and_keeps_live_status(self):
        root = self.home / "antigravity"
        path = root / "conversations" / "recent #1.db"
        path.parent.mkdir(parents=True)
        with closing(sqlite3.connect(path)) as conn:
            conn.execute("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)")
            conn.executemany("INSERT INTO gen_metadata VALUES (?, ?)", [(1, metadata()), (2, metadata(False))])
            conn.commit()
        os.utime(path, (self.now, self.now))
        cutoff_day = collect._epoch_to_local_date(self.now)
        cache = {}
        args = (root, cache, self.now - 86400, cutoff_day, self.now, [], [])
        rows, live = collect._collect_antigravity_sessions(*args)
        self.assertEqual(rows, [{
            "date": cutoff_day, "provider": "antigravity", "model": "1320",
            "input": 5230, "output": 806, "cache_read": 6981, "cache_write": 0,
            "sessions": 1, "active_s": 0, "estimated": True, "project": "",
        }])
        self.assertEqual(live[0]["provider"], "antigravity")
        with patch.object(collect, "_read_agy_db", side_effect=AssertionError("unchanged database reread")):
            self.assertEqual(collect._collect_antigravity_sessions(*args), (rows, live))
        with patch.object(collect, "_read_agy_db", side_effect=sqlite3.OperationalError("database is locked")):
            self.assertEqual(collect._collect_antigravity_sessions(root, {}, *args[2:]), ([], live))

    def test_agy_db_reads_wal_database_without_wal_file(self):
        root = self.home / "antigravity_wal"
        path = root / "conversations" / "orphan_wal.db"
        path.parent.mkdir(parents=True)
        with closing(sqlite3.connect(path)) as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("CREATE TABLE gen_metadata (idx INTEGER, data BLOB)")
            conn.executemany("INSERT INTO gen_metadata VALUES (?, ?)", [(1, metadata()), (2, metadata(False))])
            conn.commit()
        wal = path.with_name(path.name + "-wal")
        shm = path.with_name(path.name + "-shm")
        if wal.exists():
            wal.unlink()
        if shm.exists():
            shm.unlink()
        os.utime(path, (self.now, self.now))
        cutoff_day = collect._epoch_to_local_date(self.now)
        cache = {}
        args = (root, cache, self.now - 86400, cutoff_day, self.now, [], [])
        rows, live = collect._collect_antigravity_sessions(*args)
        self.assertEqual(rows, [{
            "date": cutoff_day, "provider": "antigravity", "model": "1320",
            "input": 5230, "output": 806, "cache_read": 6981, "cache_write": 0,
            "sessions": 1, "active_s": 0, "estimated": True, "project": "",
        }])

    def codex_log(self, name, at, limits):
        path = self.home / ".codex/sessions" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        stamp = datetime.fromtimestamp(at, timezone.utc).isoformat()
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps({"timestamp": stamp, "payload": {"rate_limits": limits}}) + "\n")
        return path

    def limits(self, now=None, errors=None, **options):
        errors = [] if errors is None else errors
        return collect.collect_limits(self.cache, errors, self.home, self.now if now is None else now, **options)

    def ask(self, provider, *answers):
        """Install `provider` with these answers, one per question; an exception is a failed question."""
        command = collect.ASK_PROGRAMS[provider][0]
        question = Mock(side_effect=list(answers))
        for patcher in (
            patch.object(collect, "_find_program", side_effect=lambda name, home=None: name if name == command else None),
            patch.dict(collect.ASK_PROGRAMS, {provider: (command, question)}),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        return question

    def test_codex_log_numbers_are_dated_by_their_line_and_unknown_after_the_reset(self):
        read_at = self.now - 5000
        reset = self.now + 100
        path = self.codex_log("a.jsonl", read_at, {
            "primary": {"used_percent": 30, "window_minutes": 300, "resets_at": reset}, "secondary": None})
        os.utime(path, (self.now, self.now))
        five = self.limits()["codex"]["five"]
        self.assertEqual((five["remaining"], five["read_at"]), (70.0, read_at))
        with patch.object(collect, "_read_codex_limits", side_effect=AssertionError("unchanged log reread")):
            five = self.limits(reset + 1)["codex"]["five"]
        self.assertEqual((five["remaining"], five["resets_at"], five["read_at"]), (None, None, read_at))

    def test_new_codex_event_updates_a_cached_answer_without_another_question(self):
        reset = self.now + 3000
        question = self.ask("codex", ({"five": collect._limit_window(80, reset, 300),
                                      "week": collect._limit_window(90, reset, 10080)}, None))
        self.limits()
        self.codex_log("live.jsonl", self.now + 10, {
            "limit_id": "codex", "primary": {"used_percent": 27, "window_minutes": 300, "resets_at": reset}})
        entry = self.limits(self.now + 15)["codex"]
        self.assertEqual((entry["five"]["remaining"], entry["week"]["remaining"]), (73, 90))
        self.assertEqual(entry["source"], "log")
        with patch.object(collect, "_asked_limits", side_effect=AssertionError("unexpected CLI probe")):
            quick = collect._program_limits("codex", self.cache, self.now + 15, [], [], self.home,
                                            False, log_only=True)
        self.assertEqual(quick, entry)
        self.assertEqual(question.call_count, 1)

    def test_codex_append_with_frozen_directory_metadata(self):
        def event(used):
            return {"primary": {"used_percent": used, "window_minutes": 300, "resets_at": self.now + 500}}

        files = []
        for i in range(9):
            path = self.codex_log(f"{i}.jsonl", self.now - i - 30, event(10))
            os.utime(path, (self.now - i, self.now - i))
            files.append((str(path), path.stat().st_size, path.stat().st_mtime_ns))
        with patch.object(collect, "_iter_recent_files", return_value=files):
            self.assertEqual(self.limits()["codex"]["five"]["remaining"], 90)
            for i in (2, 8):
                path = self.codex_log(f"{i}.jsonl", self.now + i, event(20 + i))
                os.utime(path, (self.now - i, self.now - i))
                with patch.object(collect, "_read_codex_limits", wraps=collect._read_codex_limits) as read:
                    entry = self.limits(self.now + i)["codex"]
                    self.assertEqual(read.call_count, 1)
                self.assertEqual((entry["five"]["remaining"], entry["read_at"]), (80 - i, self.now + i))
            self.codex_log("0.jsonl", self.now - 1, event(99))
            self.assertEqual(self.limits(self.now + 10)["codex"]["read_at"], self.now + 8)

    def test_local_files_keep_cli_groups_times_and_explicit_blocks(self):
        reset = self.now + 500
        base = collect._limit_window(80, reset, 300)
        for provider in collect.ASK_PROGRAMS:
            windows = {"five": base, "week_extra": collect._limit_window(42, reset, 10080, "Extra")}
            collect._write_json_atomic(self.cache / collect.ASK_CACHE_FILES[provider], {
                "version": collect.ASK_CACHE_VERSION, "windows": windows, "read_at": self.now,
                "reached": {"until": None} if provider == "codex" else None})
        snapshot = {"five": dict(base, remaining=60, read_at=self.now + 5),
                    "week_extra": dict(base, remaining=1), "week": dict(base, read_at=self.now + 100)}
        self.write_json(".claude/limits-claude.json", {"at": self.now + 9, "claude": snapshot})
        self.write_json(".claude/limits.json", {"at": self.now + 9, "agy": {"gemini": snapshot}})
        self.codex_log("live.jsonl", self.now + 5, {"primary": {
            "used_percent": 40, "window_minutes": 300, "resets_at": reset}})
        with patch.object(collect, "_asked_limits", side_effect=AssertionError("unexpected CLI probe")):
            for provider in collect.ASK_PROGRAMS:
                entry = collect._program_limits(provider, self.cache, self.now + 10, [], [], self.home,
                                                False, log_only=True)
                self.assertEqual((entry["five"]["remaining"], entry["read_at"]), (60, self.now + 5))
                self.assertEqual(entry["week_extra"]["read_at"], self.now)
                self.assertEqual(entry["week_extra"]["group"], "Extra")
                self.assertIsNone(entry["week"])
                if provider == "antigravity":
                    self.assertEqual(entry["five"]["group"], "Gemini")
                if provider == "codex":
                    self.assertEqual(entry["reached"], {"until": None})

    def test_codex_log_skips_the_limit_of_another_model(self):
        window = {"used_percent": 60, "window_minutes": 300, "resets_at": self.now + 100}
        self.codex_log("a.jsonl", self.now - 60, {"limit_id": "codex", "primary": window})
        self.codex_log("a.jsonl", self.now - 30, {"limit_id": "codex_other", "primary": dict(window, used_percent=3)})
        self.assertEqual(self.limits()["codex"]["five"]["remaining"], 40.0)

    def test_codex_log_cut_off_is_not_one_percent_left(self):
        reset = self.now + 100
        self.codex_log("a.jsonl", self.now - 60, {
            "primary": {"used_percent": 99, "window_minutes": 300, "resets_at": reset},
            "secondary": {"used_percent": 60, "window_minutes": 10080, "resets_at": reset + 9999},
            "rate_limit_reached_type": "rate_limit_reached"})
        codex = self.limits()["codex"]
        self.assertEqual(codex["reached"], {"until": reset})
        self.assertEqual(codex["five"]["remaining"], 0)

    def test_codex_windows_are_named_by_duration(self):
        windows, blocked = collect._codex_windows({
            "primary": {"used_percent": 73, "window_minutes": 43200}, "secondary": None})
        self.assertEqual((list(windows), blocked), (["month"], False))
        windows, _ = collect._codex_windows({
            "primary": {"used_percent": 10, "window_minutes": 300}, "secondary": {"used_percent": 40, "window_minutes": 10080}})
        self.assertEqual({key: window["remaining"] for key, window in windows.items()}, {"five": 90, "week": 60})

    def codex_answer(self, five=26, week=40, allowed=True, **extra):
        main = {"limitId": "codex", "limitName": None,
                "primary": {"usedPercent": five, "windowDurationMins": 300, "resetsAt": self.now + 100},
                "secondary": {"usedPercent": week, "windowDurationMins": 10080, "resetsAt": self.now + 9000},
                "rateLimitReachedType": None}
        return {"ordinaryUsageAllowed": allowed, "rateLimits": main, "rateLimitsByLimitId": {"codex": main, **extra}}

    def test_codex_word_counts_more_than_its_percentages(self):
        windows, reached = collect._codex_usage(self.codex_answer(allowed=False))
        self.assertEqual((windows["five"]["remaining"], reached), (74, {"until": None}))
        windows, reached = collect._codex_usage(self.codex_answer(five=99, allowed=False))
        self.assertEqual((windows["five"]["remaining"], reached), (0, {"until": self.now + 100}))
        self.assertIsNone(collect._codex_usage(self.codex_answer())[1])

    def test_codex_limit_of_one_model_gets_its_own_rows(self):
        other = {"limitName": "Example Model", "primary": {"usedPercent": 100, "windowDurationMins": 300, "resetsAt": self.now + 5}}
        windows, reached = collect._codex_usage(self.codex_answer(codex_example=other))
        self.assertEqual(windows["five"]["remaining"], 74)
        self.assertEqual((windows["five_example_model"]["remaining"], windows["five_example_model"]["group"]), (0, "Example Model"))
        self.assertIsNone(reached)
        self.assertIsNone(collect._reached(windows))

    def test_a_question_is_asked_every_five_minutes_and_sooner_only_on_refresh(self):
        window = {"five": collect._limit_window(50, None, 300)}
        question = self.ask("codex", *[(window, None)] * 5)
        for at, fresh, count in ((0, False, 1), (299, False, 1), (300, False, 2), (305, True, 2), (311, True, 3), (320, False, 3)):
            self.limits(self.now + at, fresh=fresh)
            self.assertEqual(question.call_count, count, at)

    def test_a_failed_question_keeps_the_last_good_numbers_with_their_own_time(self):
        reset = self.now + 3000
        window = {"five": collect._limit_window(50, reset, 300)}
        for provider in collect.ASK_PROGRAMS:
            with self.subTest(provider=provider):
                question = self.ask(provider, (window, None), subprocess.TimeoutExpired("x", 1), collect._Unanswered("not signed in"))
                errors = []
                self.limits(errors=errors)
                failed = self.limits(self.now + 300, errors)[provider]
                self.assertEqual(errors, [f"limits.{provider}: TimeoutExpired"])
                self.assertEqual((failed["five"]["remaining"], failed["five"]["read_at"], failed["read_at"]), (50, self.now, self.now))
                self.assertEqual(failed["problem"], "no answer")
                self.limits(self.now + 599)
                self.assertEqual(question.call_count, 2)
                self.assertEqual(self.limits(self.now + 600)[provider]["problem"], "not signed in")
                after = self.limits(reset)[provider]
                self.assertEqual((after["five"]["remaining"], after["five"]["resets_at"]), (None, None))

    def test_one_question_at_a_time_and_a_dead_lock_is_given_up(self):
        question = self.ask("codex", ({"five": collect._limit_window(50, None)}, None))
        self.cache.mkdir(mode=0o700, exist_ok=True)
        lock = self.cache / "codex-quota.lock"
        lock.touch()
        self.assertIsNone(self.limits()["codex"])
        old = time.time() - collect.ASK_LOCK_STALE - 1
        os.utime(lock, (old, old))
        self.limits()
        self.assertEqual(self.limits()["codex"]["five"]["remaining"], 50)
        self.assertEqual(question.call_count, 1)
        self.assertFalse(lock.exists())

    def test_a_program_that_is_not_installed_has_no_entry(self):
        self.assertEqual(self.limits(), dict.fromkeys(collect.LIMIT_PROVIDERS))

    def test_a_probe_can_be_switched_off(self):
        for command, provider in (("CLAUDE", "claude"), ("CODEX", "codex"), ("AGY", "antigravity")):
            question = self.ask(provider)
            with patch.dict(os.environ, {f"HERDR_CONTROL_{command}_PROBE": "0"}):
                self.assertIsNone(self.limits()[provider])
            question.assert_not_called()

    def test_opencode_limits_use_the_newest_quota_error_and_only_emit_safe_fields(self):
        root = self.home / ".local" / "share" / "opencode" / "log"
        root.mkdir(parents=True)
        path = root / "opencode.log"
        older = 'ERROR  2026-11-19T12:00:00Z QuotaExceeded: OpenCode Go usage limit reached (weekly, resets in 3d).'
        latest = ('2026-11-20T12:00:00Z level=ERROR cause="AI.Error: OpenCode Go usage limit reached '
                  '(monthly, resets in 6d). https://example.com/workspace/private-id"')
        info = latest.replace("level=ERROR", "level=INFO").replace("monthly", "weekly")
        path.write_text(f"{older}\n{latest}\n{info}\n", encoding="utf-8")
        epoch, _ = collect._parse_iso_to_epoch("2026-11-20T12:00:00Z")
        self.assertEqual(collect.collect_limits(self.cache, [], self.home, epoch)["opencode"], {
            "reached": {"window": "monthly", "resets_at": epoch + 6 * 86400},
            "source": "log",
        })
        self.assertIsNone(collect.opencode_limits(self.home, epoch + 6 * 86400))
        path.write_text(f"{older}\n{latest.replace('monthly', 'unknown')}\n", encoding="utf-8")
        self.assertIsNone(collect.opencode_limits(self.home, epoch))
        path.write_text(info, encoding="utf-8")
        self.assertIsNone(collect.opencode_limits(self.home, epoch))
        path.unlink()
        self.assertIsNone(collect.opencode_limits(self.home, epoch))

    def test_opencode_limit_tail_is_bounded_and_parses_compound_duration(self):
        path = self.home / "opencode.log"
        line = "ERROR  2026-11-20T12:00:00+00:00 OpenCode Go usage limit reached (5-hour, resets in 1h 30m)."
        path.write_bytes(f"{line}\n{'x' * 200}\n{line}\n".encode())
        epoch, _ = collect._parse_iso_to_epoch("2026-11-20T12:00:00Z")
        self.assertEqual(collect._parse_opencode_limit(collect._newest_log_lines(path, 128), epoch), {
            "reached": {"window": "5-hour", "resets_at": epoch + 5400}, "source": "log",
        })
        self.assertIsNone(collect._parse_opencode_limit(collect._newest_log_lines(path, 40), epoch))

    def opencode_body(self, rolling=1, weekly=13, monthly=6, statuses=("ok", "ok", "ok")):
        return {
            "usage": {
                "rolling": {"status": statuses[0], "percent": rolling, "resetsAt": "2026-11-27T23:40:26.000Z"},
                "weekly": {"status": statuses[1], "percent": weekly, "resetsAt": "2026-11-30T00:00:00.000Z"},
                "monthly": {"status": statuses[2], "percent": monthly, "resetsAt": "2026-12-24T17:21:38.000Z"},
            }
        }

    def test_opencode_usage_parses_windows_and_rate_limited_status(self):
        rolling, _ = collect._parse_iso_to_epoch("2026-11-27T23:40:26.000Z")
        weekly, _ = collect._parse_iso_to_epoch("2026-11-30T00:00:00.000Z")
        monthly, _ = collect._parse_iso_to_epoch("2026-12-24T17:21:38.000Z")
        self.assertEqual(
            collect._opencode_usage_windows(self.opencode_body(statuses=("rate-limited", "ok", "ok"))),
            {
                "five": {"remaining": 99.0, "resets_at": rolling, "window_minutes": 300, "status": "rate-limited"},
                "week": {"remaining": 87.0, "resets_at": weekly, "window_minutes": 10080, "status": "ok"},
                "month": {"remaining": 94.0, "resets_at": monthly, "window_minutes": 43200, "status": "ok"},
            },
        )

    def test_opencode_usage_rejects_bad_types_and_ranges(self):
        cases = []
        for window, field, value in [
            ("rolling", "percent", "1"),
            ("rolling", "percent", 101),
            ("rolling", "percent", -1),
            ("rolling", "percent", True),
            ("rolling", "status", "limited"),
            ("rolling", "resetsAt", 123),
            ("rolling", "resetsAt", "not-a-date"),
        ]:
            body = self.opencode_body()
            body["usage"][window][field] = value
            cases.append(body)
        missing = self.opencode_body()
        del missing["usage"]["weekly"]
        cases.extend([missing, {"usage": []}, {}, []])
        for body in cases:
            with self.subTest(body=body):
                self.assertIsNone(collect._opencode_usage_windows(body))

    def test_opencode_usage_request_uses_the_fixed_host_and_a_normal_user_agent(self):
        captured = {}

        class Response:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def read(self, limit):
                return b"{}"

        def fake_open(request, timeout):
            captured["url"] = request.full_url
            captured["timeout"] = timeout
            captured["headers"] = {key.lower(): value for key, value in request.header_items()}
            return Response()

        with patch.object(collect, "_opencode_open", side_effect=fake_open):
            self.assertEqual(collect._opencode_fetch_body("sk-test-key"), b"{}")
        self.assertEqual(captured["url"], collect.OPENCODE_USAGE_URL)
        self.assertEqual(captured["timeout"], collect.OPENCODE_USAGE_TIMEOUT)
        self.assertEqual(captured["headers"]["authorization"], "Bearer sk-test-key")
        self.assertEqual(captured["headers"]["user-agent"], "herdr-control/1.0")

    def test_opencode_usage_without_key_makes_no_request(self):
        errors = []
        with patch.dict(os.environ, {}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", side_effect=AssertionError("request")), \
                patch.object(collect.urllib.request, "urlopen", side_effect=AssertionError("urllib")):
            self.assertIsNone(collect.opencode_usage(self.cache, self.now, errors, home=self.home))
        self.assertEqual(errors, [])
        self.assertFalse((self.cache / "opencode-usage.json").exists())

    def test_opencode_usage_caches_for_60_seconds_without_the_key(self):
        key = "sk-fake-SECRET-TOKEN-123"
        errors = []
        first_body = json.dumps(self.opencode_body()).encode()
        second_body = json.dumps(self.opencode_body(rolling=5)).encode()
        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": key}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", return_value=first_body) as fetch:
            first = collect.opencode_usage(self.cache, self.now, errors, home=self.home)
            second = collect.opencode_usage(self.cache, self.now + 59, errors, home=self.home)
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(first, second)
        self.assertEqual(first["read_at"], self.now)
        self.assertEqual(errors, [])
        self.assertNotIn(key, (self.cache / "opencode-usage.json").read_text(encoding="utf-8"))

        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": key}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", return_value=second_body) as fetch:
            third = collect.opencode_usage(self.cache, self.now + 60, errors, home=self.home)
        self.assertEqual(fetch.call_count, 1)
        self.assertEqual(third["five"]["remaining"], 95.0)
        self.assertEqual(third["read_at"], self.now + 60)
        self.assertEqual(errors, [])

    def test_opencode_usage_errors_never_include_the_key(self):
        key = "sk-fake-SECRET-TOKEN-456"
        errors = []
        failure = urllib.error.HTTPError(collect.OPENCODE_USAGE_URL, 401, "Unauthorized", {}, None)
        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": key}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", side_effect=failure):
            self.assertIsNone(collect.opencode_limits(self.home, self.now, self.cache, errors))
        self.assertEqual(errors, ["opencode usage: HTTP 401"])
        serialized = json.dumps({
            "errors": errors,
            "cache": (self.cache / "opencode-usage.json").read_text(encoding="utf-8"),
        })
        self.assertNotIn(key, serialized)

    def test_opencode_usage_timeout_and_bad_body_are_short_errors(self):
        errors = []
        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": "fake-key"}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", side_effect=TimeoutError):
            self.assertIsNone(collect.opencode_usage(self.cache, self.now, errors, home=self.home))
        self.assertEqual(errors, ["opencode usage: timeout"])

        errors = []
        body = json.dumps(self.opencode_body(rolling=101)).encode()
        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": "fake-key"}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", return_value=body):
            self.assertIsNone(collect.opencode_usage(self.cache, self.now + 120, errors, home=self.home))
        self.assertEqual(errors, ["opencode usage: invalid response"])

    def test_opencode_api_windows_keep_an_active_log_signal(self):
        root = self.home / ".local" / "share" / "opencode" / "log"
        root.mkdir(parents=True)
        (root / "opencode.log").write_text(
            "2026-11-20T12:00:00Z level=ERROR QuotaExceeded: "
            "OpenCode Go usage limit reached (monthly, resets in 6d).\n",
            encoding="utf-8",
        )
        epoch, _ = collect._parse_iso_to_epoch("2026-11-20T12:00:00Z")
        body = json.dumps(self.opencode_body()).encode()
        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": "fake-key"}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", return_value=body):
            result = collect.opencode_limits(self.home, epoch, self.cache, [])
        self.assertEqual(result["source"], "api")
        self.assertEqual(result["five"]["remaining"], 99.0)
        self.assertEqual(result["reached"], {"window": "monthly", "resets_at": epoch + 6 * 86400})

    def credential_row(self, credential_id, provider, value, active=1, updated=None):
        updated = self.now if updated is None else updated
        return (
            credential_id,
            provider,
            provider,
            json.dumps(value),
            None,
            None,
            active,
            updated,
            updated,
        )

    def write_opencode_store(self, rows, name="opencode.db", root=None):
        root = root or (self.home / ".local" / "share" / "opencode")
        root.mkdir(parents=True, exist_ok=True)
        path = root / name
        with closing(sqlite3.connect(path)) as conn:
            conn.execute(
                "CREATE TABLE credential ("
                "id text PRIMARY KEY, integration_id text, label text NOT NULL, value text NOT NULL, "
                "connector_id text, method_id text, active integer, time_created INTEGER NOT NULL, "
                "time_updated INTEGER NOT NULL)"
            )
            conn.executemany(
                "INSERT INTO credential (id, integration_id, label, value, connector_id, method_id, "
                "active, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                rows,
            )
            conn.commit()
        return path

    def test_opencode_go_store_reads_only_the_go_api_key(self):
        key = "sk-fake-GO-STORE-0001"
        path = self.write_opencode_store([
            self.credential_row("go", "opencode-go", {"type": "key", "key": key}),
            self.credential_row("router", "openrouter", {"type": "key", "key": "sk-fake-OTHER-ROUTER"}),
            self.credential_row("oc", "opencode", {"type": "key", "key": "sk-fake-OTHER-OPENCODE"}),
        ])
        rows, state = collect._read_opencode_credentials(path)
        self.assertEqual(state, "ok")
        self.assertEqual([row["provider"] for row in rows], ["opencode-go"])
        notes = []
        with patch.dict(os.environ, {}, clear=True):
            token, info = collect.opencode_go_token(self.home, notes)
        self.assertEqual(token, key)
        self.assertEqual(info, {"source": "store", "type": "key"})
        self.assertEqual(notes, [])

    def test_opencode_go_oauth_and_console_rows_are_ignored(self):
        path = self.write_opencode_store([
            self.credential_row("go", "opencode-go", {
                "type": "oauth", "access": "fake-access", "refresh": "fake-refresh", "expires": self.now,
            }),
        ])
        with closing(sqlite3.connect(path)) as conn:
            conn.execute(
                "CREATE TABLE account (id text PRIMARY KEY, email text NOT NULL, url text NOT NULL, "
                "access_token text NOT NULL, refresh_token text NOT NULL, token_expiry integer, "
                "time_created integer NOT NULL, time_updated integer NOT NULL)"
            )
            conn.execute(
                "INSERT INTO account VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ("console", "user@example.test", "https://console.example.test", "console-token", "refresh", 0, self.now, self.now),
            )
            conn.commit()
        self.write_json(".local/share/opencode/auth.json", {
            "opencode-go": {"type": "api", "key": "sk-fake-GO-LEGACY-0012"},
        })
        with patch.dict(os.environ, {}, clear=True):
            token, info = collect.opencode_go_token(self.home)
        self.assertIsNone(token)
        self.assertEqual(info, {"source": "store", "type": "oauth"})

    def test_opencode_go_legacy_auth_json_is_the_last_fallback(self):
        key = "sk-fake-GO-LEGACY-0002"
        self.write_json(".local/share/opencode/auth.json", {
            "opencode-go": {"type": "api", "key": key},
            "openrouter": {"type": "api", "key": "sk-fake-OTHER-ROUTER"},
        })
        with patch.dict(os.environ, {}, clear=True):
            token, info = collect.opencode_go_token(self.home)
        self.assertEqual(token, key)
        self.assertEqual(info, {"source": "auth.json", "type": "api"})

    def test_opencode_go_key_lookup_can_be_disabled(self):
        self.write_opencode_store([
            self.credential_row("go", "opencode-go", {"type": "key", "key": "sk-fake-GO-STORE-0003"}),
        ])
        with patch.dict(os.environ, {"HERDR_CONTROL_OPENCODE_KEY_LOOKUP": "0"}, clear=True):
            token, info = collect.opencode_go_token(self.home)
        self.assertIsNone(token)
        self.assertEqual(info, {"source": "disabled", "type": "none"})

        env_key = "sk-fake-ENV-0004"
        with patch.dict(os.environ, {
            "HERDR_CONTROL_OPENCODE_KEY_LOOKUP": "0",
            "OPENCODE_GO_API_KEY": env_key,
        }, clear=True):
            token, info = collect.opencode_go_token(self.home)
        self.assertEqual(token, env_key)
        self.assertEqual(info, {"source": "env", "type": "api"})

    def test_opencode_go_env_key_has_priority_over_local_sources(self):
        self.write_opencode_store([
            self.credential_row("go", "opencode-go", {"type": "key", "key": "sk-fake-GO-STORE-0005"}),
        ])
        self.write_json(".local/share/opencode/auth.json", {
            "opencode-go": {"type": "api", "key": "sk-fake-GO-LEGACY-0006"},
        })
        env_key = "sk-fake-ENV-0007"
        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": env_key}, clear=True):
            token, info = collect.opencode_go_token(self.home)
        self.assertEqual(token, env_key)
        self.assertEqual(info, {"source": "env", "type": "api"})

    def test_opencode_go_unknown_credential_schema_adds_one_note(self):
        root = self.home / ".local" / "share" / "opencode"
        root.mkdir(parents=True)
        with closing(sqlite3.connect(root / "opencode.db")) as conn:
            conn.execute("CREATE TABLE credential (id text PRIMARY KEY, integration_id text, label text)")
            conn.commit()
        notes = []
        with patch.dict(os.environ, {}, clear=True):
            token, info = collect.opencode_go_token(self.home, notes)
        self.assertIsNone(token)
        self.assertEqual(info, {"source": "none", "type": "none"})
        self.assertEqual(notes, ["opencode key lookup: unknown credential schema"])

    def test_opencode_go_missing_credential_table_adds_one_note(self):
        root = self.home / ".local" / "share" / "opencode"
        root.mkdir(parents=True)
        with closing(sqlite3.connect(root / "opencode.db")) as conn:
            conn.execute("CREATE TABLE message (id text PRIMARY KEY)")
            conn.commit()
        notes = []
        with patch.dict(os.environ, {}, clear=True):
            token, info = collect.opencode_go_token(self.home, notes)
        self.assertIsNone(token)
        self.assertEqual(info, {"source": "none", "type": "none"})
        self.assertEqual(notes, ["opencode key lookup: credential table not found"])

    def test_opencode_go_store_key_is_used_but_never_serialized(self):
        key = "sk-fake-GO-STORE-SECRET-0008"
        self.write_opencode_store([
            self.credential_row("go", "opencode-go", {"type": "key", "key": key}),
        ])
        errors, notes = [], []
        captured = {}
        body = json.dumps(self.opencode_body()).encode()

        def fake_fetch(token):
            captured["token"] = token
            return body

        with patch.dict(os.environ, {}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", side_effect=fake_fetch):
            limits = collect.opencode_limits(self.home, self.now, self.cache, errors, notes)
        self.assertEqual(captured["token"], key)
        self.assertEqual(limits["source"], "api")
        self.assertEqual(errors, [])
        self.assertEqual(notes, [])
        self.assertNotIn(key, json.dumps({"limits": limits, "errors": errors, "notes": notes}))
        self.assertNotIn(key, (self.cache / "opencode-usage.json").read_text(encoding="utf-8"))

        errors, notes = [], []
        failure = urllib.error.HTTPError(collect.OPENCODE_USAGE_URL, 401, "Unauthorized", {}, None)
        with patch.dict(os.environ, {}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", side_effect=failure):
            kept = collect.opencode_limits(self.home, self.now + 61, self.cache, errors, notes)
        self.assertEqual(kept["read_at"], self.now)
        self.assertEqual(errors, ["opencode usage: HTTP 401"])
        self.assertNotIn(key, json.dumps({"errors": errors, "notes": notes}))
        self.assertNotIn(key, (self.cache / "opencode-usage.json").read_text(encoding="utf-8"))

    def test_opencode_go_store_honors_xdg_data_home_opencode_db_and_channel_names(self):
        key = "sk-fake-GO-XDG-0009"
        xdg = self.home / "xdg"
        self.write_opencode_store(
            [self.credential_row("go", "opencode-go", {"type": "key", "key": key})],
            root=xdg / "opencode",
        )
        with patch.dict(os.environ, {"XDG_DATA_HOME": str(xdg)}, clear=True):
            token, _ = collect.opencode_go_token(self.home)
        self.assertEqual(token, key)

        absolute = self.home / "custom" / "go.db"
        self.write_opencode_store(
            [self.credential_row("go", "opencode-go", {"type": "key", "key": "sk-fake-GO-ABSOLUTE-0010"})],
            root=absolute.parent,
            name=absolute.name,
        )
        with patch.dict(os.environ, {"OPENCODE_DB": str(absolute)}, clear=True):
            token, _ = collect.opencode_go_token(self.home)
        self.assertEqual(token, "sk-fake-GO-ABSOLUTE-0010")

        relative = "opencode-dev.db"
        self.write_opencode_store(
            [self.credential_row("go", "opencode-go", {"type": "key", "key": "sk-fake-GO-CHANNEL-0011"})],
            name=relative,
        )
        with patch.dict(os.environ, {
            "OPENCODE_DB": relative,
            "XDG_DATA_HOME": str(self.home / ".local" / "share"),
        }, clear=True):
            token, _ = collect.opencode_go_token(self.home)
        self.assertEqual(token, "sk-fake-GO-CHANNEL-0011")

    def test_limits_files_expire(self):
        limits = {"five": {"remaining": 87.0, "resets_at": None}, "week": None}
        self.write_json(".claude/limits-claude.json", {"at": self.now - 6 * 3600 + 1, "claude": limits})
        self.write_json(".claude/limits.json", {"at": self.now - 3599, "agy": {"gemini": limits}})
        data = self.limits()
        self.assertEqual(data["claude"]["five"], {"remaining": 87.0, "resets_at": None, "read_at": self.now - 6 * 3600 + 1, "snapshot": True})
        self.assertEqual((data["antigravity"]["source"], data["antigravity"]["five"]["group"]), ("file", "Gemini"))
        self.assertEqual(self.limits(self.now + 1), dict.fromkeys(collect.LIMIT_PROVIDERS))

    AGY_REPLY = {"status": "SUCCESS", "command": {"data": {"groups": [
        {"name": "Gemini Models", "buckets": [
            {"window": "weekly", "remaining_fraction": 0.46, "reset_time": "2026-11-24T18:00:00Z"},
            {"window": "5h", "remaining_fraction": 0.874, "reset_time": "2026-11-20T18:00:00Z"},
        ]},
        {"name": "Claude and GPT models", "buckets": [
            {"window": "weekly", "remaining_fraction": 1}, {"window": "5h", "remaining_fraction": 0},
            {"window": "daily", "remaining_fraction": 0.5}, None,
        ]},
        None,
    ]}}}

    def test_agy_shows_both_groups(self):
        windows = collect._agy_windows(self.AGY_REPLY)
        self.assertEqual({key: (window["remaining"], window["group"]) for key, window in windows.items()}, {
            "five": (87.4, "Gemini"), "week": (46.0, "Gemini"),
            "five_claude_and_gpt": (0, "Claude and GPT"), "week_claude_and_gpt": (100, "Claude and GPT"),
        })
        self.assertEqual(windows["five"]["resets_at"], 1795197600)
        self.assertIsNone(collect._reached(windows), "the empty group stops only its own models")
        for bad in ({}, [], None, {"command": {"data": {"groups": 3}}}):
            self.assertEqual(collect._agy_windows(bad), {})

    def test_agy_is_asked_on_windows_without_a_setting(self):
        binary = self.agy_file(b"1.6.2")
        with patch.object(collect, "IS_WINDOWS", True), patch.dict(os.environ, {}, clear=True), \
                patch.object(collect, "_find_program", side_effect=lambda name, home=None: binary if name == "agy" else None), \
                patch.object(collect, "_question", return_value=json.dumps(self.AGY_REPLY)) as question:
            self.assertEqual(self.limits()["antigravity"]["five"]["remaining"], 87.4)
        self.assertEqual(question.call_args.args[0], [binary, "usage", "--json"])

    def agy_file(self, version):
        path = self.home / "agy.exe"
        path.write_bytes(b"x9.9.9" * 100 + (b"\xff Go buildinf:" + b"\0" * 90 + b"false" + version + b"\n" if version else b""))
        return str(path)

    def test_an_agy_that_could_open_its_updater_window_is_never_started_on_windows(self):
        for version, problem in ((b"1.5.30", "update Antigravity to see its limits"), (b"", "version unknown, not asked")):
            with self.subTest(version=version), patch.object(collect, "IS_WINDOWS", True), \
                    patch.object(collect, "_question", side_effect=AssertionError("agy started")), \
                    patch.object(collect.subprocess, "Popen", side_effect=AssertionError("agy started")):
                with self.assertRaises(collect._Unanswered) as caught:
                    collect._ask_agy(self.agy_file(version), self.cache)
                self.assertEqual(str(caught.exception), problem)
        for version in (b"1.6.2", b"1.10.0", b"2.0.0"):
            self.assertGreaterEqual(collect._agy_version(self.agy_file(version)), collect.AGY_MIN_VERSION_WINDOWS)
        self.assertIsNone(collect._agy_version(str(self.home / "missing.exe")))

    def test_every_question_starts_without_a_window_and_without_the_updater(self):
        """Fails when a program is started past `_question`, or `_question` loses the variable or the flag."""
        binary = self.agy_file(b"1.6.2")
        starts = []

        def popen(cmd, **options):
            starts.append((cmd, options))
            raise OSError

        with patch.object(collect.subprocess, "Popen", side_effect=popen), \
                patch.object(collect, "CREATE_NO_WINDOW", 0x08000000), \
                patch.dict(os.environ, {"OPENAI_API_KEY": "x", "ANTHROPIC_AUTH_TOKEN": "x", "KEEP_ME": "y"}), \
                patch.object(collect, "_find_program", side_effect=lambda name, home=None: binary if name == "agy" else name):
            self.limits()
        self.assertEqual(len(starts), 3)
        for cmd, options in starts:
            self.assertEqual(options["env"]["AGY_CLI_DISABLE_AUTO_UPDATE"], "1")
            self.assertEqual(options["creationflags"] & 0x08000000, 0x08000000)
            self.assertEqual(options["creationflags"] & 0x8, 0, "a detached process gives its children visible consoles")
            self.assertEqual((options["env"].get("OPENAI_API_KEY"), options["env"].get("ANTHROPIC_AUTH_TOKEN")), (None, None))
            self.assertEqual(options["env"]["KEEP_ME"], "y")

    def test_agy_is_started_in_one_place_only(self):
        source = Path(collect.__file__).read_text(encoding="utf-8")
        calls = [node for node in ast.walk(ast.parse(source)) if isinstance(node, ast.Call)]
        named = lambda call, *names: getattr(call.func, "id", getattr(call.func, "attr", None)) in names
        for call in calls:
            if named(call, "_run", "run", "check_output", "call", "Popen"):
                self.assertNotIn("agy", ast.unparse(call))
        self.assertEqual(sum(named(call, "Popen") for call in calls), 2)

    def question(self, code, *args, **options):
        python = getattr(sys, "_base_executable", None) or sys.executable
        return collect._question([python, "-I", "-c", code], self.home, *args, **options)

    def test_question_returns_the_answer_while_the_program_still_runs(self):
        code = "import sys,time\nprint('noise')\nprint(sys.stdin.readline(),flush=True)\nsys.stdin.read()"
        self.assertEqual(self.question(code, [{"id": 2}], lambda message: message.get("id")), 2)
        self.assertEqual(self.question("print('all')").strip(), "all")
        with self.assertRaises(collect._Unanswered):
            self.question("print('{}')", (), lambda message: None)

    def test_a_question_that_hangs_ends_with_its_children(self):
        code = ("import subprocess,sys,time\n"
                "p=subprocess.Popen([sys.executable,'-I','-c','import time;time.sleep(60)'],creationflags=%d)\n"
                "open('child','w').write(str(p.pid))\ntime.sleep(60)" % collect.CREATE_NO_WINDOW)
        started = time.monotonic()
        with self.assertRaises(subprocess.TimeoutExpired):
            self.question(code, timeout=3)
        self.assertLess(time.monotonic() - started, 10)
        pid = int((self.home / "child").read_text())
        for _ in range(40):
            if not self.is_running(pid):
                return
            time.sleep(0.05)
        self.fail("a child stayed behind")

    def is_running(self, pid):
        if os.name == "nt":
            kernel32 = collect.ctypes.WinDLL("kernel32")
            kernel32.OpenProcess.restype = collect.ctypes.c_void_p
            handle = collect.ctypes.c_void_p(kernel32.OpenProcess(0x100000, False, pid))
            if not handle:
                return False
            try:
                return kernel32.WaitForSingleObject(handle, 0) != 0
            finally:
                kernel32.CloseHandle(handle)
        try:
            os.kill(pid, 0)
            return True
        except ProcessLookupError:
            return False

    def claude_payload(self, models="absent", five=20, precise=None):
        limits = {
            "five_hour": {"utilization": five, "utilization_precise": precise, "resets_at": "2026-12-05T15:40:00+00:00"},
            "seven_day": {"utilization": 40, "resets_at": "2026-12-11T17:00:00+00:00"},
        }
        if models != "absent":
            limits["model_scoped"] = models
        return {"subscription_type": "fake-subscription", "rate_limits_available": True, "rate_limits": limits}

    def test_claude_usage_parses_account_and_model_windows(self):
        windows = collect._claude_usage_windows(self.claude_payload(models=[{
            "display_name": "Fable", "utilization": 25, "utilization_precise": 24.7,
            "resets_at": "2026-12-11T17:00:00+00:00",
        }]))
        week_at, _ = collect._parse_iso_to_epoch("2026-12-11T17:00:00+00:00")
        self.assertEqual((windows["five"]["remaining"], windows["week"]["remaining"]), (80, 60))
        self.assertEqual(windows["week_fable"], {
            "remaining": 75.3, "resets_at": week_at, "window_minutes": 10080, "group": "Fable"})

    def test_a_blocked_claude_has_nothing_left(self):
        windows = collect._claude_usage_windows(self.claude_payload(five=100, precise=99.9))
        self.assertEqual(windows["five"]["remaining"], 0)
        self.assertEqual(collect._reached(windows), {"until": windows["five"]["resets_at"]})

    def test_claude_usage_accepts_missing_null_and_empty_model_windows(self):
        for models in ("absent", None, []):
            with self.subTest(models=models):
                self.assertEqual(set(collect._claude_usage_windows(self.claude_payload(models))), {"five", "week"})
        self.assertEqual(collect._claude_usage_windows({"rate_limits_available": False, "rate_limits": None}), {})

    def test_claude_answer_takes_only_a_successful_control_response(self):
        self.assertIsNone(collect._claude_answer({"type": "system"}))
        self.assertEqual(collect._claude_answer({"type": "control_response", "response": {"subtype": "success", "response": {"a": 1}}}), {"a": 1})
        with self.assertRaises(collect._Unanswered):
            collect._claude_answer({"type": "control_response", "response": {"subtype": "error"}})

    def test_claude_model_slug_and_group_rules(self):
        rows = [{"display_name": name, "utilization": 10} for name in
                ("  Fable Pro 2  ", "!!!", 123, "a" * 60, "Fourth", "Fifth", "Sixth")] + [{"display_name": "No Percent"}]
        windows = collect._claude_usage_windows({"rate_limits": {"model_scoped": rows}})
        self.assertEqual(list(windows)[:2], ["week_fable_pro_2", "week_" + "a" * 40])
        self.assertLessEqual(len(windows), 6)
        self.assertEqual(windows["week_fable_pro_2"]["group"], "Fable Pro 2")
        self.assertEqual(windows["week_" + "a" * 40]["group"], "a" * 24)

    def test_the_cache_holds_only_normalized_windows(self):
        with patch.object(collect, "_find_program", side_effect=lambda name, home=None: name if name == "claude" else None), \
                patch.object(collect, "_question", return_value=self.claude_payload()) as question:
            self.limits()
        self.assertEqual(question.call_args.args[0], [
            "claude", "-p", "--no-session-persistence", "--setting-sources=",
            "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"])
        text = (self.cache / "claude-usage.json").read_text(encoding="utf-8")
        self.assertEqual(set(json.loads(text)), {"version", "asked_at", "problem", "windows", "reached", "read_at"})
        self.assertNotIn("fake-subscription", text)

    def claude_sources(self, file_at, file, probe):
        """The plugin's file beside an answer that is 100 seconds old."""
        self.write_json(".claude/limits-claude.json", {"at": file_at, "claude": file})
        self.ask("claude", (probe, None))
        self.limits(self.now - 100)
        return self.limits()["claude"]

    def test_claude_windows_keep_their_own_times(self):
        reset = self.now + 9000
        claude = self.claude_sources(
            self.now - 5 * 3600, {"five": {"remaining": 80, "resets_at": reset}, "week": {"remaining": 60, "resets_at": reset}},
            {"five": collect._limit_window(70, reset, 300), "week_fable": collect._limit_window(50, reset, 10080, "Fable")})
        self.assertEqual((claude["five"]["remaining"], claude["five"]["read_at"]), (70, self.now - 100))
        self.assertEqual((claude["week"]["remaining"], claude["week"]["read_at"]), (60, self.now - 5 * 3600))
        self.assertEqual((claude["read_at"], claude["source"]), (self.now - 100, "cli"))

    def test_claude_file_wins_only_with_news(self):
        reset = self.now + 9000
        probe = {"five": collect._limit_window(70, reset, 300), "week": collect._limit_window(50, reset, 10080)}
        claude = self.claude_sources(
            self.now - 50, {"five": {"remaining": 65, "resets_at": reset}, "week": {"remaining": 55, "resets_at": reset}}, probe)
        self.assertEqual((claude["five"]["remaining"], claude["five"]["read_at"]), (65, self.now - 50))
        # An idle session writes the number it remembers again; within one window more cannot be left.
        self.assertEqual((claude["week"]["remaining"], claude["week"]["read_at"]), (50, self.now - 100))

    def test_a_newer_window_replaces_one_that_was_reset(self):
        old = {"five": dict(collect._limit_window(2, self.now - 10, 300), read_at=self.now - 100)}
        new = {"five": dict(collect._limit_window(100, None), read_at=self.now)}
        self.assertEqual(collect._merge_windows(old, new)["five"],
                         {"remaining": 100, "resets_at": None, "read_at": self.now, "window_minutes": 300})

    def test_opencode_keeps_its_last_good_numbers_after_a_failure(self):
        body = json.dumps(self.opencode_body()).encode()
        with patch.dict(os.environ, {"OPENCODE_GO_API_KEY": "fake-key"}, clear=True), \
                patch.object(collect, "_opencode_fetch_body", side_effect=[body, TimeoutError()]):
            first = collect.opencode_usage(self.cache, self.now, [], home=self.home)
            for at in (60, 70):
                self.assertEqual(collect.opencode_usage(self.cache, self.now + at, [], home=self.home), first)
        self.assertEqual(first["read_at"], self.now)


if __name__ == "__main__":
    unittest.main()
