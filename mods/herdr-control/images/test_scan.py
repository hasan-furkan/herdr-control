import json
import os
import shutil
import struct
import sys
import tempfile
import time
import unittest
import zlib
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scan  # noqa: E402


def make_png(w=8, h=8, seed=0):
    """A small valid PNG built with zlib/struct only."""
    raw = b""
    for y in range(h):
        raw += b"\x00" + b"".join(bytes(((x * 7 + seed) % 256, (y * 5) % 256, seed % 256)) for x in range(w))

    def chunk(tag, data):
        body = tag + data
        return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


class Base(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="scan-test-")
        self.store = os.path.join(self.root, "store")
        self.paste = os.path.join(self.root, "paste")
        self.events = os.path.join(self.root, "events")
        os.makedirs(self.paste)
        self.counter = 0

    def tearDown(self):
        shutil.rmtree(self.root, ignore_errors=True)

    def run_scan(self, **kw):
        kw.setdefault("resizer", scan.NoResizer())
        return scan.run(self.store, self.paste, self.events, **kw)

    def add_paste(self, terminal="t1", w=8, h=8, ns=None, age=60):
        d = os.path.join(self.paste, terminal)
        os.makedirs(d, exist_ok=True)
        self.counter += 1
        ns = ns or (1_700_000_000_000_000_000 + self.counter * 1_000_000_000)
        path = os.path.join(d, "herdr-paste-%d.png" % ns)
        with open(path, "wb") as f:
            f.write(make_png(w, h, self.counter))
        old = time.time() - age
        os.utime(path, (old, old))
        return path

    def add_image(self, name="shot.png", w=8, h=8, age=60):
        self.counter += 1
        path = os.path.join(self.root, name)
        with open(path, "wb") as f:
            f.write(make_png(w, h, self.counter))
        old = time.time() - age
        os.utime(path, (old, old))
        return path

    def add_event(self, terminal, path, at=None, raw=None, age=60, name=None):
        os.makedirs(self.events, exist_ok=True)
        self.counter += 1
        name = name or "%d-%04x.json" % (1_800_000_000_000 + self.counter, self.counter)
        p = os.path.join(self.events, name)
        with open(p, "w", encoding="utf-8") as f:
            f.write(raw if raw is not None else json.dumps({"v": 1, "at": at or 1_800_000_000_000 + self.counter, "terminal": terminal, "path": path, "tool": "Read"}))
        old = time.time() - age
        os.utime(p, (old, old))
        return p

    def snapshot(self):
        out = {}
        for base, _, files in os.walk(self.store):
            for f in files:
                p = os.path.join(base, f)
                out[p] = os.stat(p).st_mtime_ns
        return out


class FileResizer(scan.NoResizer):
    """Writes a small file for every job, on every platform."""

    def make(self, src, jobs, orient=1):
        for dst, _ in jobs:
            with open(dst, "wb") as f:
                f.write(make_png(4, 4))
        return [True] * len(jobs)


class ScanTests(Base):
    def test_paste_import(self):
        self.add_paste("t1", 20, 10)
        out = self.run_scan()
        self.assertEqual(out["version"], 1)
        self.assertEqual(out["paste_dir"], self.paste)
        self.assertEqual(len(out["items"]), 1)
        it = out["items"][0]
        self.assertEqual((it["kind"], it["terminal"], it["w"], it["h"]), ("pasted", "t1", 20, 10))
        self.assertEqual(len(it["id"]), 16)
        self.assertEqual(it["at"], 1_700_000_001_000)
        self.assertTrue(os.path.isfile(os.path.join(self.store, it["full"])))
        self.assertEqual(it["thumb"], it["full"])

    def test_event_import(self):
        img = self.add_image()
        self.add_event("t2", img)
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(out["items"][0]["kind"], "viewed")
        self.assertEqual(out["items"][0]["terminal"], "t2")
        self.assertEqual(out["items"][0]["name"], "shot.png")

    def test_pasted_wins_over_viewed(self):
        p = self.add_paste("t1")
        self.add_event("t1", p, at=1_900_000_000_000)
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(out["items"][0]["kind"], "pasted")
        self.assertEqual(out["items"][0]["at"], 1_900_000_000_000)

    def test_viewed_then_pasted_upgrades(self):
        p = self.add_paste("t1")
        self.add_event("t1", p, at=1_100_000_000_000)
        empty = os.path.join(self.root, "empty")
        os.makedirs(empty)
        first = scan.run(self.store, empty, self.events, resizer=scan.NoResizer())
        self.assertEqual(first["items"][0]["kind"], "viewed")
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(out["items"][0]["kind"], "pasted")

    def test_overwritten_file_gives_second_item(self):
        img = self.add_image("same.png")
        self.add_event("t1", img)
        self.run_scan()
        with open(img, "wb") as f:
            f.write(make_png(9, 9, 99))
        old = time.time() - 30
        os.utime(img, (old, old))
        self.add_event("t1", img)
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 2)
        self.assertEqual(len({i["id"] for i in out["items"]}), 2)

    def test_processed_event_not_resolved_again(self):
        img = self.add_image("again.png")
        ev = self.add_event("t1", img)
        first = self.run_scan()
        self.assertEqual(len(first["items"]), 1)
        with open(img, "wb") as f:
            f.write(make_png(11, 11, 5))
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(out["items"][0]["w"], 8)
        self.assertTrue(os.path.exists(ev), "event files are not deleted on processing")

    def test_same_id_two_terminals_share_files(self):
        img = self.add_image()
        self.add_event("t1", img)
        self.add_event("t2", img)
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 2)
        a, b = out["items"]
        self.assertEqual(a["id"], b["id"])
        self.assertNotEqual(a["terminal"], b["terminal"])
        self.assertEqual(a["full"], b["full"])

    def test_viewed_again_updates_at(self):
        img = self.add_image()
        self.add_event("t1", img, at=1_800_000_000_100)
        self.run_scan()
        self.add_event("t1", img, at=1_800_000_999_000)
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(out["items"][0]["at"], 1_800_000_999_000)

    def test_per_terminal_bound_and_file_removal(self):
        paths = [self.add_paste("t1") for _ in range(scan.PER_TERMINAL_MAX + 3)]
        out = self.run_scan()
        self.assertEqual(len(out["items"]), scan.PER_TERMINAL_MAX)
        files = [f for f in os.listdir(self.store) if scan.STORE_FILE_RE.match(f)]
        self.assertEqual(len(files), scan.PER_TERMINAL_MAX)
        self.assertEqual(len(paths), scan.PER_TERMINAL_MAX + 3)
        # dropped pastes are not imported again and nothing is written
        before = self.snapshot()
        out2 = self.run_scan()
        self.assertEqual(len(out2["items"]), scan.PER_TERMINAL_MAX)
        self.assertEqual(before, self.snapshot())

    def test_bound_removes_old_files_when_new_arrive(self):
        for _ in range(scan.PER_TERMINAL_MAX):
            self.add_paste("t1")
        first = self.run_scan()
        oldest = first["items"][-1]
        self.add_paste("t1", ns=1_700_000_000_000_000_000 + 999 * 1_000_000_000)
        out = self.run_scan()
        self.assertEqual(len(out["items"]), scan.PER_TERMINAL_MAX)
        self.assertFalse(os.path.exists(os.path.join(self.store, oldest["full"])))

    def test_total_bound(self):
        old_total = scan.TOTAL_MAX
        scan.TOTAL_MAX = 5
        try:
            for t in range(4):
                for _ in range(3):
                    self.add_paste("t%d" % t)
            out = self.run_scan()
            self.assertEqual(len(out["items"]), 5)
        finally:
            scan.TOTAL_MAX = old_total

    def test_bad_events_ignored(self):
        text = self.add_root_text()
        big = os.path.join(self.root, "big.png")
        with open(big, "wb") as f:
            f.write(make_png(4, 4))
        old_max = scan.MAX_FILE_BYTES
        self.add_event("t1", "", raw="{not json")
        self.add_event("t1", "", raw=json.dumps([1, 2]))
        self.add_event("t1", "\\\\server\\share\\x.png")
        self.add_event("t1", "//server/share/x.png")
        self.add_event("t1", text)
        self.add_event("t1", os.path.join(self.root, "missing.png"))
        self.add_event("bad terminal!", big)
        self.add_event("t" * 65, big)
        self.add_event("t1", "relative/x.png")
        self.add_event("t1", self.root)
        scan.MAX_FILE_BYTES = 10
        try:
            self.add_event("t1", big)
            out = self.run_scan()
        finally:
            scan.MAX_FILE_BYTES = old_max
        self.assertEqual(out["items"], [])
        self.assertTrue(any("network" in e for e in out["errors"]))

    def add_root_text(self):
        p = os.path.join(self.root, "note.png")
        with open(p, "wb") as f:
            f.write(b"this is not an image at all, only text" * 5)
        old = time.time() - 60
        os.utime(p, (old, old))
        return p

    def test_wrong_extension_is_ignored_and_fake_png_fails(self):
        p = os.path.join(self.root, "a.txt")
        with open(p, "wb") as f:
            f.write(make_png())
        self.add_event("t1", p)
        out = self.run_scan()
        self.assertEqual(out["items"], [])
        self.add_event("t1", self.add_root_text())
        out = self.run_scan()
        self.assertEqual(out["items"], [])
        self.assertTrue(out["errors"])

    def test_young_unparsable_event_waits(self):
        img = self.add_image()
        name = "%d-aaaa.json" % 1_800_000_000_001
        path = self.add_event("t1", img, raw="{\"v\":1,", age=0, name=name)
        out = self.run_scan()
        self.assertEqual(out["items"], [])
        with open(path, "w", encoding="utf-8") as f:
            f.write(json.dumps({"v": 1, "at": 1_800_000_000_001, "terminal": "t1", "path": img}))
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)

    def test_idle_run_writes_nothing(self):
        self.add_paste("t1")
        self.add_event("t1", self.add_image())
        self.run_scan()
        before = self.snapshot()
        t0 = time.time()
        for _ in range(3):
            self.run_scan()
        self.assertEqual(before, self.snapshot())
        self.assertLess((time.time() - t0) / 3, 0.3)

    def test_missing_paste_folder(self):
        shutil.rmtree(self.paste)
        out = self.run_scan()
        self.assertIsNone(out["paste_dir"])
        self.assertEqual(out["items"], [])
        self.assertTrue(os.path.isdir(self.events))

    def test_event_pruning(self):
        old = self.add_event("t1", "", raw="{}", age=25 * 3600)
        fresh = self.add_event("t1", "", raw="{}", age=60)
        foreign = os.path.join(self.events, "notes.txt")
        with open(foreign, "w") as f:
            f.write("x")
        os.utime(foreign, (1, 1))
        self.run_scan()
        self.assertFalse(os.path.exists(old))
        self.assertTrue(os.path.exists(fresh))
        self.assertTrue(os.path.exists(foreign))

    def test_event_count_pruning(self):
        old_keep = scan.EVENT_KEEP
        scan.EVENT_KEEP = 3
        try:
            paths = [self.add_event("t1", "", raw="{}") for _ in range(6)]
            self.run_scan()
        finally:
            scan.EVENT_KEEP = old_keep
        self.assertEqual([os.path.exists(p) for p in paths], [False] * 3 + [True] * 3)

    def test_lock_takeover_of_stale_lock(self):
        os.makedirs(self.store)
        lock = os.path.join(self.store, ".lock")
        with open(lock, "w") as f:
            f.write("999999")
        old = time.time() - 120
        os.utime(lock, (old, old))
        self.add_paste("t1")
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertFalse(os.path.exists(lock))

    def test_fresh_lock_times_out_with_current_index(self):
        self.add_paste("t1")
        self.run_scan()
        self.add_paste("t1")
        lock = os.path.join(self.store, ".lock")
        with open(lock, "w") as f:
            f.write("1")
        t0 = time.time()
        out = self.run_scan(lock_wait=0.4)
        self.assertLess(time.time() - t0, 2)
        self.assertEqual(len(out["items"]), 1)
        self.assertTrue(os.path.exists(lock))

    def test_header_parsers(self):
        self.assertEqual(scan.sniff(make_png(3, 5)), ("png", 3, 5))
        gif = b"GIF89a" + struct.pack("<HH", 7, 9) + b"\0" * 20
        self.assertEqual(scan.sniff(gif), ("gif", 7, 9))
        bmp = b"BM" + b"\0" * 12 + struct.pack("<I", 40) + struct.pack("<ii", 6, -4) + b"\0" * 20
        self.assertEqual(scan.sniff(bmp), ("bmp", 6, 4))
        jpg = b"\xff\xd8\xff\xe0" + struct.pack(">H", 4) + b"\0\0" + b"\xff\xc0" + struct.pack(">HBHH", 11, 8, 30, 40) + b"\0" * 8
        self.assertEqual(scan.sniff(jpg), ("jpg", 40, 30))
        vp8x = b"RIFF\0\0\0\0WEBPVP8X" + b"\0" * 4 + b"\0" * 4 + (99).to_bytes(3, "little") + (49).to_bytes(3, "little")
        self.assertEqual(scan.sniff(vp8x), ("webp", 100, 50))
        self.assertIsNone(scan.sniff(b"not an image"))

    def test_truncated_png_is_rejected(self):
        p = self.add_paste("t1")
        with open(p, "rb") as f:
            data = f.read()
        with open(p, "wb") as f:
            f.write(data[:-20])
        old = time.time() - 60
        os.utime(p, (old, old))
        out = self.run_scan()
        self.assertEqual(out["items"], [])
        self.assertTrue(out["errors"])
        before = self.snapshot()
        out = self.run_scan()  # remembered as bad: not retried
        self.assertEqual(before, self.snapshot())
        self.assertEqual(out["errors"], [])


class ReviewFixTests(Base):
    def test_failure_keeps_current_items(self):
        self.add_paste("t1")
        self.run_scan()
        import io
        import contextlib
        orig = scan.run

        def boom(*a, **k):
            raise RuntimeError("x")

        scan.run = boom
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                scan.main(["--store", self.store, "--paste-dir", self.paste, "--event-dir", self.events])
        finally:
            scan.run = orig
        out = json.loads(buf.getvalue())
        self.assertEqual(len(out["items"]), 1)
        self.assertNotIn("store", out["items"][0])
        self.assertTrue(out["errors"][0].startswith("scan failed"))

    def test_pixel_limits(self):
        p = self.add_paste("t1", 20000, 2)  # edge over 16384 declared in a tiny file
        out = self.run_scan()
        self.assertEqual(out["items"], [])
        self.assertTrue(out["errors"])
        before = self.snapshot()
        self.assertEqual(self.run_scan()["errors"], [])  # recorded as bad
        self.assertEqual(before, self.snapshot())
        self.assertTrue(os.path.exists(p))
        old = scan.MAX_PIXELS
        scan.MAX_PIXELS = 100
        try:
            self.add_paste("t2", 20, 20)
            out = self.run_scan()
        finally:
            scan.MAX_PIXELS = old
        self.assertEqual(out["items"], [])

    def test_store_bound_counts_real_use(self):
        old = scan.STORE_MAX_BYTES
        try:
            self.add_paste("t1", 800, 800)
            first = self.run_scan(resizer=FileResizer())
            self.assertNotIn("store", first["items"][0])
            with open(os.path.join(self.store, "index.json"), encoding="utf-8") as f:
                rec = json.load(f)["items"][0]
            self.assertGreater(rec["store"], rec["bytes"])
            scan.STORE_MAX_BYTES = rec["store"] + 10
            self.add_paste("t1", 800, 800)
            out = self.run_scan()
            self.assertEqual(len(out["items"]), 1)
        finally:
            scan.STORE_MAX_BYTES = old

    def test_old_index_without_store_field_loads(self):
        self.add_paste("t1")
        self.run_scan()
        path = os.path.join(self.store, "index.json")
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        for it in data["items"]:
            it.pop("store", None)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(data, f)
        before = self.snapshot()
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(before, self.snapshot())


class BudgetTests(Base):
    def index_items(self):
        with open(os.path.join(self.store, "index.json"), encoding="utf-8") as f:
            return json.load(f)

    def test_budget_limits_imports_and_sets_more(self):
        for _ in range(3):
            self.add_paste("t1")
        out = self.run_scan(budget=0)
        self.assertEqual(len(out["items"]), 1)
        self.assertTrue(out["more"])
        out = self.run_scan(budget=0)
        self.assertEqual(len(out["items"]), 2)
        self.assertTrue(out["more"])
        out = self.run_scan(budget=0)
        self.assertEqual(len(out["items"]), 3)
        self.assertFalse(out["more"])

    def test_newest_first(self):
        old = self.add_paste("t1", ns=1_700_000_000_000_000_000)
        self.add_paste("t1", ns=1_700_000_900_000_000_000)
        out = self.run_scan(budget=0)
        self.assertEqual(out["items"][0]["at"], 1_700_000_900_000)

    def test_unreached_events_stay_unprocessed(self):
        a, b = self.add_image("a.png"), self.add_image("b.png")
        self.add_event("t1", a, at=1_800_000_000_100)
        self.add_event("t1", b, at=1_800_000_000_200)
        out = self.run_scan(budget=0)
        self.assertEqual(len(out["items"]), 1)
        self.assertTrue(out["more"])
        self.assertEqual(len(self.index_items()["events"]), 1)
        out = self.run_scan(budget=0)
        self.assertEqual(len(out["items"]), 2)
        self.assertFalse(out["more"])
        self.assertEqual(len(self.index_items()["events"]), 2)

    def test_index_written_during_long_import(self):
        class Stop(BaseException):
            pass

        class Dying(scan.NoResizer):
            calls = 0

            def make(self, src, jobs, orient=1):
                Dying.calls += 1
                if Dying.calls == 3:
                    raise Stop()
                return [False] * len(jobs)

        for _ in range(4):
            self.add_paste("t1", 600, 600)
        with self.assertRaises(Stop):
            self.run_scan(resizer=Dying(), write_every=1)
        self.assertEqual(len(self.index_items()["items"]), 2)
        self.assertFalse(os.path.exists(os.path.join(self.store, ".lock")))
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 4)

    def test_transient_event_failure_retried_then_given_up(self):
        img = os.path.join(self.root, "slow.png")
        with open(img, "wb") as f:
            f.write(make_png(8, 8)[:-20])  # still being written
        ev = self.add_event("t1", img, age=10)
        out = self.run_scan()
        self.assertEqual(out["items"], [])
        self.assertFalse(out["more"])
        self.assertEqual(self.index_items()["events"], {})
        with open(img, "wb") as f:
            f.write(make_png(8, 8))
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(len(self.index_items()["events"]), 1)
        # an event older than 60 s is processed even when the import failed
        img2 = os.path.join(self.root, "slow2.png")
        with open(img2, "wb") as f:
            f.write(make_png(9, 9)[:-20])
        self.add_event("t1", img2, age=120)
        self.run_scan()
        self.assertEqual(len(self.index_items()["events"]), 2)
        self.assertTrue(os.path.exists(ev))


def tiff(order, value, typ=3, extra_tag=True):
    e = "<" if order == "II" else ">"
    entries = b""
    count = 2 if extra_tag else 1
    if extra_tag:
        entries += struct.pack(e + "HHI", 0x0100, 3, 1) + struct.pack(e + "HH", 5, 0)
    entries += struct.pack(e + "HHI", 0x0112, typ, 1) + struct.pack(e + "HH", value, 0)
    return order.encode() + struct.pack(e + "HI", 42, 8) + struct.pack(e + "H", count) + entries + b"\0\0\0\0"


def jpeg_with(exif_tiff):
    body = b"Exif\0\0" + exif_tiff
    sof = b"\xff\xc0" + struct.pack(">HBHHB", 11, 8, 30, 40, 1) + b"\0\0"
    return b"\xff\xd8\xff\xe1" + struct.pack(">H", len(body) + 2) + body + sof + b"\xff\xd9"


class OrientationParserTests(unittest.TestCase):
    def test_jpeg_both_byte_orders(self):
        for order in ("II", "MM"):
            for value in range(1, 9):
                self.assertEqual(scan.orientation(jpeg_with(tiff(order, value))), value)
                self.assertEqual(scan.orientation(jpeg_with(tiff(order, value, extra_tag=False))), value)

    def test_png_and_webp(self):
        data = tiff("MM", 6)
        png = make_png(4, 4)
        crc = struct.pack(">I", zlib.crc32(b"eXIf" + data) & 0xFFFFFFFF)
        chunk = struct.pack(">I", len(data)) + b"eXIf" + data + crc
        png = png[:33] + chunk + png[33:]
        self.assertEqual(scan.orientation(png), 6)
        self.assertEqual(scan.sniff(png)[1:], (4, 4))
        riff = b"RIFF\0\0\0\0WEBP" + b"EXIF" + struct.pack("<I", len(data) + 6) + b"Exif\0\0" + data
        self.assertEqual(scan.orientation(riff), 6)

    def test_malformed_means_one(self):
        self.assertEqual(scan.orientation(jpeg_with(tiff("II", 9))), 1)
        self.assertEqual(scan.orientation(jpeg_with(tiff("II", 0))), 1)
        self.assertEqual(scan.orientation(jpeg_with(tiff("II", 6, typ=4))), 1)
        self.assertEqual(scan.orientation(jpeg_with(b"XX\x2a\0\x08\0\0\0")), 1)
        self.assertEqual(scan.orientation(jpeg_with(tiff("II", 6)[:12])), 1)
        self.assertEqual(scan.orientation(b""), 1)
        self.assertEqual(scan.orientation(b"\xff\xd8\xff\xe1\xff\xff"), 1)
        self.assertEqual(scan.orientation(make_png(3, 3)), 1)


try:
    from PIL import Image, ImageOps
except ImportError:  # pragma: no cover
    Image = None


def corners(im):
    w, h = im.size
    pts = [(w // 10, h // 10), (w - w // 10 - 1, h // 10), (w // 10, h - h // 10 - 1), (w - w // 10 - 1, h - h // 10 - 1)]
    return [im.convert("RGB").getpixel(p) for p in pts]


def close(a, b):
    return all(max(abs(x - y) for x, y in zip(p, q)) < 60 for p, q in zip(a, b))


@unittest.skipUnless(sys.platform == "win32" and Image is not None, "needs GDI+ and Pillow")
class OrientationPixelTests(Base):
    def raw_image(self, w=1000, h=600):
        im = Image.new("RGB", (w, h))
        for (x0, y0, c) in ((0, 0, (255, 0, 0)), (w // 2, 0, (0, 255, 0)), (0, h // 2, (0, 0, 255)), (w // 2, h // 2, (255, 255, 0))):
            im.paste(c, (x0, y0, x0 + w // 2, y0 + h // 2))
        return im

    def test_all_orientations(self):
        gdip = scan.GdiPlus()
        try:
            for o in range(1, 9):
                with self.subTest(orientation=o):
                    store = os.path.join(self.root, "s%d" % o)
                    d = os.path.join(self.paste, "t1")
                    os.makedirs(d, exist_ok=True)
                    raw = self.raw_image()
                    exif = Image.Exif()
                    exif[0x0112] = o
                    p = os.path.join(d, "herdr-paste-%d.jpg" % (1_700_000_000_000_000_000 + o * 10**9))
                    raw.save(p, "JPEG", quality=100, subsampling=0, exif=exif)
                    old = time.time() - 60
                    os.utime(p, (old, old))
                    upright = ImageOps.exif_transpose(Image.open(p))
                    out = scan.run(os.path.join(self.root, "s%d" % o), self.paste, self.events, resizer=gdip)
                    it = [i for i in out["items"] if i["name"] == os.path.basename(p)][0]
                    self.assertEqual((it["w"], it["h"]), upright.size)
                    for key, edge in (("thumb", 480),):
                        im = Image.open(os.path.join(os.path.join(self.root, "s%d" % o), it[key]))
                        scale = edge / max(upright.size)
                        self.assertEqual(im.size, (round(upright.size[0] * scale), round(upright.size[1] * scale)))
                        self.assertTrue(close(corners(im), corners(upright)), (corners(im), corners(upright)))
                        self.assertFalse(im.getexif().get(0x0112))
        finally:
            gdip.close()

    def test_unrotated_control(self):
        d = os.path.join(self.paste, "t1")
        os.makedirs(d)
        raw = self.raw_image()
        p = os.path.join(d, "herdr-paste-1700000001000000000.png")
        raw.save(p)
        old = time.time() - 60
        os.utime(p, (old, old))
        out = scan.run(self.store, self.paste, self.events)
        it = out["items"][0]
        self.assertEqual((it["w"], it["h"]), (1000, 600))
        im = Image.open(os.path.join(self.store, it["thumb"]))
        self.assertEqual(im.size, (480, 288))
        self.assertTrue(close(corners(im), corners(raw)))


@unittest.skipUnless(sys.platform == "win32", "GDI+ resizer is Windows only")
class WindowsResizeTests(Base):
    def test_thumb_and_view_sizes(self):
        self.add_paste("t1", 2560, 1440)
        out = scan.run(self.store, self.paste, self.events)
        it = out["items"][0]
        self.assertEqual((it["w"], it["h"]), (2560, 1440))
        self.assertNotEqual(it["thumb"], it["full"])
        self.assertNotEqual(it["view"], it["full"])
        self.assertEqual(scan.sniff(scan.read_head(os.path.join(self.store, it["thumb"]))), ("png", 480, 270))
        self.assertEqual(scan.sniff(scan.read_head(os.path.join(self.store, it["view"]))), ("png", 1600, 900))

    def test_medium_image_view_is_full(self):
        self.add_paste("t1", 1000, 500)
        out = scan.run(self.store, self.paste, self.events)
        it = out["items"][0]
        self.assertEqual(it["view"], it["full"])
        self.assertEqual(scan.sniff(scan.read_head(os.path.join(self.store, it["thumb"]))), ("png", 480, 240))


class PluginPasteTests(Base):
    """Pictures the Claude Code plugin saves for images pasted into Claude."""

    def add_copy(self, stem, age=60, ext="png"):
        os.makedirs(self.events, exist_ok=True)
        self.counter += 1
        path = os.path.join(self.events, "claude-paste-%s.%s" % (stem, ext))
        with open(path, "wb") as f:
            f.write(make_png(8, 8, self.counter))
        old = time.time() - age
        os.utime(path, (old, old))
        return path

    def add_pasted_event(self, stem, terminal="t1", age=60, copy_age=60, **extra):
        copy = self.add_copy(stem, age=copy_age)
        rec = {"v": 1, "at": int(stem.split("-")[0]), "terminal": terminal, "path": copy, "kind": "pasted", "tool": "prompt"}
        rec.update(extra)
        ev = self.add_event(terminal, copy, raw=json.dumps(rec), age=age, name=stem + ".json")
        return copy, ev

    def test_pasted_event_becomes_pasted_item(self):
        copy, _ = self.add_pasted_event("1800000000001-0a0b0c0d", terminal="t7")
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        it = out["items"][0]
        self.assertEqual((it["kind"], it["terminal"]), ("pasted", "t7"))
        self.assertEqual(it["name"], os.path.basename(copy))
        self.assertTrue(os.path.isfile(os.path.join(self.store, it["thumb"])))

    def test_event_name_overrides_and_bad_names_fall_back(self):
        cases = [
            ("shot.png", "shot.png"),
            ("C:\\Users\\x\\Desktop\\a b.png", "a b.png"),
            ("/tmp/dir/c.png", "c.png"),
            (".", None),
            ("..", None),
            ("", None),
            ("x" * 201, None),
            ("bad\nname.png", None),
            ("dir/", None),
            (12, None),
        ]
        for i, (given, expect) in enumerate(cases):
            stem = "18000000000%02d-0000000%d" % (i, i)
            copy, _ = self.add_pasted_event(stem, name=given)
            self.assertEqual(scan.event_name(given), expect, repr(given))
        out = self.run_scan()
        names = {it["name"] for it in out["items"]}
        self.assertIn("shot.png", names)
        self.assertIn("a b.png", names)
        self.assertIn("c.png", names)
        self.assertIn("claude-paste-1800000000003-00000003.png", names)

    def test_old_event_without_kind_stays_viewed(self):
        path = self.add_image("old.png")
        self.add_event("t1", path)
        out = self.run_scan()
        self.assertEqual(out["items"][0]["kind"], "viewed")
        self.assertEqual(out["items"][0]["name"], "old.png")
        rec = {"v": 1, "at": 1_800_000_000_100, "terminal": "t1", "path": self.add_image("o2.png"), "kind": "weird"}
        self.add_event("t1", "", raw=json.dumps(rec))
        out = self.run_scan()
        self.assertEqual({it["kind"] for it in out["items"]}, {"viewed"})

    def test_copy_removed_after_ten_minutes_but_item_stays(self):
        copy, ev = self.add_pasted_event("1800000000001-0a0b0c0d", copy_age=700)
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertFalse(os.path.exists(copy))
        self.assertTrue(os.path.exists(ev))
        out = self.run_scan()
        self.assertEqual(len(out["items"]), 1)
        self.assertEqual(out["items"][0]["kind"], "pasted")
        self.assertTrue(os.path.isfile(os.path.join(self.store, out["items"][0]["full"])))

    def test_young_copy_stays_until_ten_minutes(self):
        copy, _ = self.add_pasted_event("1800000000001-0a0b0c0d", copy_age=120)
        self.run_scan()
        self.assertTrue(os.path.exists(copy))
        old = time.time() - 700
        os.utime(copy, (old, old))
        self.run_scan()  # nothing else is new: the leftover alone is work
        self.assertFalse(os.path.exists(copy))
        self.assertEqual(len(self.run_scan()["items"]), 1)

    def test_copy_stays_while_its_event_is_unprocessed(self):
        copy, ev = self.add_pasted_event("1800000000001-0a0b0c0d", age=10, copy_age=700)
        real = scan.import_file

        def boom(*a, **k):
            raise OSError("busy")

        scan.import_file = boom
        try:
            self.run_scan()
        finally:
            scan.import_file = real
        self.assertTrue(os.path.exists(copy))
        self.run_scan()
        self.assertEqual(len(self.run_scan()["items"]), 1)
        self.assertFalse(os.path.exists(copy))

    def test_copy_without_event_waits_a_day(self):
        young = self.add_copy("1800000000005-aaaaaaaa", age=3600)
        old = self.add_copy("1800000000006-bbbbbbbb", age=25 * 3600)
        self.add_event("t1", "", raw="{}")  # some work to trigger a scan
        self.run_scan()
        self.assertTrue(os.path.exists(young))
        self.assertFalse(os.path.exists(old))

    def test_old_copy_alone_is_work(self):
        old = self.add_copy("1800000000006-bbbbbbbb", age=25 * 3600)
        self.run_scan()
        self.assertFalse(os.path.exists(old))

    def test_copy_of_a_pruned_event_goes(self):
        copy, ev = self.add_pasted_event("1800000000001-0a0b0c0d", age=25 * 3600, copy_age=60)
        self.run_scan()
        self.assertFalse(os.path.exists(ev))
        self.assertFalse(os.path.exists(copy))

    def test_other_files_are_untouched(self):
        keep = []
        for name in ("claude-paste-1-xyz.png", "claude-paste-18-0a0b0c0d.bmp", "Claude-Paste-18-0a0b0c0d.png", "photo.png", "notes.txt", "claude-paste-18-0a0b0c0d.png.bak"):
            p = os.path.join(self.events, name)
            os.makedirs(self.events, exist_ok=True)
            with open(p, "wb") as f:
                f.write(make_png())
            os.utime(p, (1, 1))
            keep.append(p)
        sub = os.path.join(self.events, "sub")
        os.makedirs(sub)
        inner = os.path.join(sub, "claude-paste-18-0a0b0c0d.png")
        with open(inner, "wb") as f:
            f.write(make_png())
        os.utime(inner, (1, 1))
        self.add_pasted_event("1800000000001-0a0b0c0d", copy_age=700)
        self.run_scan()
        for p in keep + [inner]:
            self.assertTrue(os.path.exists(p), p)

    def test_idle_second_run_does_no_work(self):
        copy, _ = self.add_pasted_event("1800000000001-0a0b0c0d", copy_age=700)
        keepme = self.add_copy("1800000000009-cccccccc", age=3600)
        self.run_scan()
        before = self.snapshot()
        index = os.path.join(self.store, "index.json")
        m = os.stat(index).st_mtime_ns
        for _ in range(3):
            self.run_scan()
        self.assertEqual(before, self.snapshot())
        self.assertEqual(m, os.stat(index).st_mtime_ns)
        self.assertTrue(os.path.exists(keepme))
        p = scan.plan(scan.load_index(self.store), self.paste, self.events, [])
        self.assertFalse(p["work"])


class PluginStateTests(Base):
    def state(self, text=None, folder=True):
        home = os.path.join(self.root, "claude")
        if folder:
            os.makedirs(os.path.join(home, "plugins"), exist_ok=True)
        if text is not None:
            with open(os.path.join(home, "plugins", "installed_plugins.json"), "w", encoding="utf-8") as f:
                f.write(text)
        with mock.patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": home}):
            return self.run_scan()["plugin"]

    def test_unknown_without_claude(self):
        self.assertIsNone(self.state(folder=False))

    def test_missing_and_installed(self):
        self.assertEqual(self.state(), "missing")
        self.assertEqual(self.state('{"version":2,"plugins":{"other@x":[{"scope":"user"}]}}'), "missing")
        self.assertEqual(self.state('{"version":2,"plugins":{"herdr-images@x":[]}}'), "missing")
        self.assertEqual(self.state('{"version":2,"plugins":{"herdr-images@x":[{"scope":"user"}]}}'), "installed")

    def test_unreadable_list_is_unknown(self):
        for text in ("{", "[]", "{}", '{"plugins":[]}', '{"plugins":null}'):
            self.assertIsNone(self.state(text), text)


@unittest.skipUnless(Image is not None, "needs Pillow")
class PillowTests(Base):
    def make(self, image, name="src.png", edges=(480, 1600), **save):
        src = os.path.join(self.root, name)
        image.save(src, **save)
        jobs = [(os.path.join(self.root, "%d.png" % e), e) for e in edges]
        orient = scan.orientation(scan.read_head(src))
        self.assertEqual(scan.PillowResizer().make(src, jobs, orient), [True] * len(jobs))
        out = []
        for dst, _ in jobs:
            with Image.open(dst) as im:
                out.append(im.convert("RGBA"))
        return out

    def test_sizes_in_job_order(self):
        thumb, view = self.make(Image.new("RGB", (3840, 2160), "red"))
        self.assertEqual((thumb.size, view.size), ((480, 270), (1600, 900)))

    def test_exif_orientation_reaches_every_size(self):
        im = Image.new("RGB", (2000, 1000), "blue")
        im.paste("red", (0, 0, 1000, 1000))
        exif = Image.Exif()
        exif[0x112] = 6  # turn clockwise: the left half ends on top
        for out in self.make(im, "src.jpg", exif=exif):
            self.assertEqual(out.size[0] * 2, out.size[1])
            top, bottom = (out.getpixel((out.size[0] // 2, out.size[1] * k // 4)) for k in (1, 3))
            self.assertGreater(top[0], 200)
            self.assertGreater(bottom[2], 200)

    def test_sixteen_bit_gray_is_not_white(self):
        im = Image.new("I;16", (800, 400), 32768)
        (thumb,) = self.make(im, edges=(480,))
        self.assertAlmostEqual(thumb.getpixel((100, 100))[0], 127, delta=2)

    def test_transparency_is_kept(self):
        (thumb,) = self.make(Image.new("RGBA", (800, 400), (255, 0, 0, 0)), edges=(480,))
        self.assertEqual(thumb.getpixel((10, 10))[3], 0)


class ChainTests(Base):
    def test_next_resizer_makes_what_failed(self):
        class Half(scan.NoResizer):
            def make(self, src, jobs, orient=1):
                return [i == 0 for i in range(len(jobs))]

        class Record(FileResizer):
            seen = []

            def make(self, src, jobs, orient=1):
                self.seen += jobs
                return super().make(src, jobs, orient)

        jobs = [(os.path.join(self.root, n), 480) for n in ("a", "b")]
        last = Record()
        self.assertEqual(scan.ChainResizer([Half(), last]).make("x", jobs), [True, True])
        self.assertEqual(last.seen, jobs[1:])
        self.assertEqual(scan.ChainResizer([Half()]).make("x", jobs), [True, False])

    @unittest.skipUnless(sys.platform.startswith("linux") and Image is not None, "Linux with Pillow")
    def test_a_failing_imagemagick_falls_back_to_pillow(self):
        exe = os.path.join(self.root, "magick")
        with open(exe, "w", encoding="utf-8") as f:
            f.write("#!/bin/sh\nexit 1\n")
        os.chmod(exe, 0o755)
        self.add_paste("t1", 800, 400)
        with mock.patch.dict(os.environ, {"PATH": self.root}):
            out = self.run_scan(resizer=None)
        self.assertTrue(out["items"][0]["thumb"].endswith(".thumb.png"))


if __name__ == "__main__":
    unittest.main()
