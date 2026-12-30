#!/usr/bin/env python3
"""Images scanner for the Herdr Control mod.

Reads the Herdr paste folder and the viewed-image event folder, copies new
images into a store with thumbnails and prints one JSON object (see
CONTRACT.md, "Images"). Standard library only, Python 3.9+.

    python -I scan.py --store <appHome>/data/herdr-control/images
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import time
import uuid

VERSION = 1
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}
MAX_FILE_BYTES = 64 * 1024 * 1024
THUMB_EDGE = 480
VIEW_EDGE = 1600
YOUNG_SECONDS = 5.0
EVENT_MAX_AGE_SECONDS = 24 * 3600
EVENT_KEEP = 500
PER_TERMINAL_MAX = 40
TOTAL_MAX = 200
STORE_MAX_BYTES = 512 * 1024 * 1024
LOCK_STALE_SECONDS = 30.0
LOCK_WAIT_SECONDS = 3.0
BAD_MAX = 500
IMPORT_BUDGET_SECONDS = 15.0
WRITE_EVERY = 10
EVENT_RETRY_SECONDS = 60.0
HEAD_BYTES = 256 * 1024
MAX_PIXELS = 100_000_000
MAX_EDGE = 16384

TERMINAL_RE = re.compile(r"^[A-Za-z0-9._-]{1,64}$")
EVENT_RE = re.compile(r"^[0-9]+-[0-9A-Za-z]+\.json$")
PASTE_NS_RE = re.compile(r"^herdr-paste-(\d{10,20})\.")
STORE_FILE_RE = re.compile(r"^[0-9a-f]{16}(\.thumb|\.view)?\.(png|jpg|gif|webp|bmp)$")
COPY_RE = re.compile(r"^claude-paste-(\d+-[0-9a-f]{8})\.(png|jpg|gif|webp)$")
COPY_DONE_SECONDS = 600
TMP_PREFIX = ".tmp-"
PLUGIN_NAME = "herdr-images"


class ImageError(Exception):
    """A file that cannot be imported."""


class Incomplete(ImageError):
    """A file that may still be written."""


# ---------------------------------------------------------------- paths


def default_paste_dir():
    session = os.environ.get("HC_SESSION") or "default"
    if not re.match(r"^[A-Za-z0-9._-]{1,64}$", session):
        session = "default"
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA")
        if not base:
            return None
        core = os.path.join(base, "herdr-core")
    else:
        state = os.environ.get("XDG_STATE_HOME") or os.path.join(
            os.path.expanduser("~"), ".local", "state"
        )
        core = os.path.join(state, "herdr-core")
    return os.path.join(core, session, "files")


def default_event_dir():
    if sys.platform == "win32":
        base = os.environ.get("LOCALAPPDATA")
        if not base:
            return None
        return os.path.join(base, "herdr-control", "image-events")
    return os.path.join(os.path.expanduser("~"), ".cache", "herdr-control", "image-events")


def plugin_state():
    """Whether Claude Code has the herdr-images plugin: "installed", "missing" or None (unknown).

    Reads only Claude Code's list of installed plugins. None also when Claude
    Code has no folder here.
    """
    base = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(os.path.expanduser("~"), ".claude")
    if not os.path.isdir(base):
        return None
    try:
        with open(os.path.join(base, "plugins", "installed_plugins.json"), "r", encoding="utf-8") as f:
            plugins = json.load(f)["plugins"]
        found = any(name.startswith(PLUGIN_NAME + "@") and entry for name, entry in plugins.items())
    except FileNotFoundError:
        return "missing"
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        return None
    return "installed" if found else "missing"


def makedirs_private(path):
    os.makedirs(path, mode=0o700, exist_ok=True)


# ---------------------------------------------------------------- image headers


def sniff(head):
    """Return (kind, width, height) from the first bytes of a file, or None."""
    try:
        if head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
            w, h = struct.unpack(">II", head[16:24])
            return ("png", w, h) if w and h else None
        if head[:6] in (b"GIF87a", b"GIF89a"):
            w, h = struct.unpack("<HH", head[6:10])
            return ("gif", w, h) if w and h else None
        if head[:2] == b"BM":
            (size,) = struct.unpack("<I", head[14:18])
            if size == 12:
                w, h = struct.unpack("<HH", head[18:22])
            else:
                w, h = struct.unpack("<ii", head[18:26])
            h = abs(h)
            return ("bmp", w, h) if w > 0 and h > 0 else None
        if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
            tag = head[12:16]
            if tag == b"VP8 " and head[23:26] == b"\x9d\x01\x2a":
                w, h = struct.unpack("<HH", head[26:30])
                w, h = w & 0x3FFF, h & 0x3FFF
            elif tag == b"VP8L" and head[20:21] == b"\x2f":
                (bits,) = struct.unpack("<I", head[21:25])
                w, h = (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
            elif tag == b"VP8X":
                w = 1 + int.from_bytes(head[24:27], "little")
                h = 1 + int.from_bytes(head[27:30], "little")
            else:
                return None
            return ("webp", w, h) if w and h else None
        if head[:2] == b"\xff\xd8":
            i = 2
            n = len(head)
            while i + 4 <= n:
                if head[i] != 0xFF:
                    i += 1
                    continue
                marker = head[i + 1]
                if marker == 0xFF:
                    i += 1
                    continue
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                if marker in (0xD9, 0xDA):
                    return None
                (seg,) = struct.unpack(">H", head[i + 2 : i + 4])
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                    h, w = struct.unpack(">HH", head[i + 5 : i + 9])
                    return ("jpg", w, h) if w and h else None
                i += 2 + seg
            return None
    except (struct.error, IndexError):
        return None
    return None


def _tiff_orientation(t):
    """Orientation (1..8) from TIFF-structured bytes (an Exif payload), else 1."""
    try:
        if t[:2] == b"II":
            e = "<"
        elif t[:2] == b"MM":
            e = ">"
        else:
            return 1
        if struct.unpack(e + "H", t[2:4])[0] != 42:
            return 1
        ifd = struct.unpack(e + "I", t[4:8])[0]
        count = struct.unpack(e + "H", t[ifd : ifd + 2])[0]
        for i in range(min(count, 256)):
            at = ifd + 2 + i * 12
            tag, typ, n = struct.unpack(e + "HHI", t[at : at + 8])
            if tag == 0x0112:
                if typ != 3 or n != 1:
                    return 1
                value = struct.unpack(e + "H", t[at + 8 : at + 10])[0]
                return value if 1 <= value <= 8 else 1
    except (struct.error, IndexError, ValueError):
        return 1
    return 1


def orientation(head):
    """EXIF orientation (1..8) from the first bytes of a JPEG, PNG or WebP; 1 when unknown or malformed."""
    try:
        if head[:2] == b"\xff\xd8":
            i = 2
            while i + 4 <= len(head):
                if head[i] != 0xFF:
                    i += 1
                    continue
                marker = head[i + 1]
                if marker == 0xFF:
                    i += 1
                    continue
                if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                if marker in (0xD9, 0xDA):
                    return 1
                (seg,) = struct.unpack(">H", head[i + 2 : i + 4])
                if marker == 0xE1 and head[i + 4 : i + 10] == b"Exif\0\0":
                    return _tiff_orientation(head[i + 10 : i + 2 + seg])
                i += 2 + seg
        elif head[:8] == b"\x89PNG\r\n\x1a\n":
            i = 8
            while i + 8 <= len(head):
                (length,) = struct.unpack(">I", head[i : i + 4])
                kind = head[i + 4 : i + 8]
                if kind == b"eXIf":
                    return _tiff_orientation(head[i + 8 : i + 8 + length])
                if kind in (b"IDAT", b"IEND"):
                    return 1
                i += 12 + length
        elif head[:4] == b"RIFF" and head[8:12] == b"WEBP":
            i = 12
            while i + 8 <= len(head):
                kind = head[i : i + 4]
                (length,) = struct.unpack("<I", head[i + 4 : i + 8])
                if kind == b"EXIF":
                    data = head[i + 8 : i + 8 + length]
                    if data[:6] == b"Exif\0\0":
                        data = data[6:]
                    return _tiff_orientation(data)
                i += 8 + length + (length & 1)
    except (struct.error, IndexError, ValueError):
        return 1
    return 1


# EXIF orientation -> GDI+ RotateFlipType
GDIP_ROTATE = {1: 0, 2: 4, 3: 2, 4: 6, 5: 5, 6: 1, 7: 7, 8: 3}


def read_head(path, count=HEAD_BYTES):
    with open(path, "rb") as f:
        return f.read(count)


def png_complete(path, size):
    if size < 24:
        return False
    with open(path, "rb") as f:
        f.seek(max(0, size - 64))
        return b"IEND" in f.read(64)


# ---------------------------------------------------------------- resizers


class GdiPlus:
    """Resize through the GDI+ flat API (Windows)."""

    PNG_CLSID = (0x557CF406, 0x1A04, 0x11D3, bytes((0x9A, 0x73, 0x00, 0x00, 0xF8, 0x1E, 0xF3, 0x2E)))

    def __init__(self):
        import ctypes
        from ctypes import c_int, c_uint, c_uint32, c_void_p, c_wchar_p, c_size_t, POINTER

        self.ct = ctypes
        lib = ctypes.WinDLL("gdiplus")
        self.lib = lib
        p = POINTER(c_void_p)

        def decl(name, *argtypes):
            fn = getattr(lib, name)
            fn.argtypes = list(argtypes)
            fn.restype = c_int
            return fn

        class StartupInput(ctypes.Structure):
            _fields_ = [
                ("GdiplusVersion", c_uint32),
                ("DebugEventCallback", c_void_p),
                ("SuppressBackgroundThread", c_int),
                ("SuppressExternalCodecs", c_int),
            ]

        class GUID(ctypes.Structure):
            _fields_ = [
                ("Data1", ctypes.c_uint32),
                ("Data2", ctypes.c_uint16),
                ("Data3", ctypes.c_uint16),
                ("Data4", ctypes.c_ubyte * 8),
            ]

        self.GUID = GUID
        self.startup = decl("GdiplusStartup", POINTER(c_size_t), POINTER(StartupInput), c_void_p)
        self.shutdown = lib.GdiplusShutdown
        self.shutdown.argtypes = [c_size_t]
        self.shutdown.restype = None
        self.from_file = decl("GdipCreateBitmapFromFile", c_wchar_p, p)
        self.get_w = decl("GdipGetImageWidth", c_void_p, POINTER(c_uint))
        self.get_h = decl("GdipGetImageHeight", c_void_p, POINTER(c_uint))
        self.from_scan0 = decl("GdipCreateBitmapFromScan0", c_int, c_int, c_int, c_int, c_void_p, p)
        self.get_gfx = decl("GdipGetImageGraphicsContext", c_void_p, p)
        self.set_interp = decl("GdipSetInterpolationMode", c_void_p, c_int)
        self.set_pixoff = decl("GdipSetPixelOffsetMode", c_void_p, c_int)
        self.new_attr = decl("GdipCreateImageAttributes", p)
        self.attr_wrap = decl("GdipSetImageAttributesWrapMode", c_void_p, c_int, c_uint32, c_int)
        self.del_attr = decl("GdipDisposeImageAttributes", c_void_p)
        self.draw = decl(
            "GdipDrawImageRectRectI",
            c_void_p, c_void_p,
            c_int, c_int, c_int, c_int,
            c_int, c_int, c_int, c_int,
            c_int, c_void_p, c_void_p, c_void_p,
        )
        self.rotate_flip = decl("GdipImageRotateFlip", c_void_p, c_int)
        self.save = decl("GdipSaveImageToFile", c_void_p, c_wchar_p, c_void_p, c_void_p)
        self.del_gfx = decl("GdipDeleteGraphics", c_void_p)
        self.del_img = decl("GdipDisposeImage", c_void_p)

        clsid = GUID()
        clsid.Data1, clsid.Data2, clsid.Data3 = self.PNG_CLSID[0], self.PNG_CLSID[1], self.PNG_CLSID[2]
        for i, b in enumerate(self.PNG_CLSID[3]):
            clsid.Data4[i] = b
        self.clsid = clsid

        token = c_size_t(0)
        inp = StartupInput(1, None, 0, 0)
        if self.startup(ctypes.byref(token), ctypes.byref(inp), None) != 0:
            raise OSError("GdiplusStartup failed")
        self.token = token

    def close(self):
        try:
            self.shutdown(self.token)
        except Exception:
            pass

    def make(self, src, jobs, orient=1):
        ct = self.ct
        results = [False] * len(jobs)
        img = ct.c_void_p()
        if self.from_file(os.path.abspath(src), ct.byref(img)) != 0 or not img.value:
            return results
        try:
            if orient in GDIP_ROTATE and GDIP_ROTATE[orient]:
                if self.rotate_flip(img, GDIP_ROTATE[orient]) != 0:
                    return results
            w, h = ct.c_uint(), ct.c_uint()
            if self.get_w(img, ct.byref(w)) != 0 or self.get_h(img, ct.byref(h)) != 0:
                return results
            sw, sh = int(w.value), int(h.value)
            for idx, (dst, edge) in enumerate(jobs):
                scale = min(1.0, edge / float(max(sw, sh)))
                dw, dh = max(1, round(sw * scale)), max(1, round(sh * scale))
                results[idx] = self._one(img, sw, sh, dw, dh, dst)
        finally:
            self.del_img(img)
        return results

    def _one(self, img, sw, sh, dw, dh, dst):
        ct = self.ct
        bmp, gfx, attr = ct.c_void_p(), ct.c_void_p(), ct.c_void_p()
        try:
            if self.from_scan0(dw, dh, 0, 0x26200A, None, ct.byref(bmp)) != 0:  # 32bppARGB
                return False
            if self.get_gfx(bmp, ct.byref(gfx)) != 0:
                return False
            self.set_interp(gfx, 7)  # high quality bicubic
            self.set_pixoff(gfx, 4)  # half
            self.new_attr(ct.byref(attr))
            if attr.value:
                self.attr_wrap(attr, 4, 0, 0)  # tile flip XY: no edge fade
            status = self.draw(gfx, img, 0, 0, dw, dh, 0, 0, sw, sh, 2, attr, None, None)
            if status != 0:
                return False
            return self.save(bmp, dst, ct.byref(self.clsid), None) == 0
        finally:
            if attr.value:
                self.del_attr(attr)
            if gfx.value:
                self.del_gfx(gfx)
            if bmp.value:
                self.del_img(bmp)


class CommandResizer:
    """Resize through an external tool (sips, magick, convert)."""

    def __init__(self, kind, exe=None):
        self.kind = kind
        self.exe = exe

    def make(self, src, jobs, orient=1):
        results = []
        if self.kind == "sips" and orient != 1:
            return [False] * len(jobs)  # sips cannot be checked here: fall back to the original
        for dst, edge in jobs:
            try:
                if self.kind == "sips":
                    cmd = ["sips", "-s", "format", "png", "-Z", str(edge), src, "--out", dst]
                else:
                    cmd = [self.exe, src + "[0]", "-auto-orient", "-resize", "%dx%d>" % (edge, edge), "-strip", "png:" + dst]
                proc = subprocess.run(
                    cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=20, check=False
                )
                results.append(proc.returncode == 0 and os.path.isfile(dst) and os.path.getsize(dst) > 0)
            except (OSError, subprocess.SubprocessError):
                results.append(False)
        return results

    def close(self):
        pass


class PillowResizer:
    def __init__(self):
        from PIL import Image  # noqa: F401

        self.Image = __import__("PIL.Image", fromlist=["Image"])

    def make(self, src, jobs, orient=1):
        results = [False] * len(jobs)
        try:
            from PIL import ImageOps

            with self.Image.open(src) as im:
                im.load()
                base = self._eight_bit(im)
                # Largest first: each smaller picture is made from the one before,
                # so a huge source is never copied at full size.
                for idx in sorted(range(len(jobs)), key=lambda i: -jobs[i][1]):
                    dst, edge = jobs[idx]
                    base.thumbnail((edge, edge), self.Image.LANCZOS)
                    # thumbnail() keeps the source's EXIF, so turn a copy each time.
                    ImageOps.exif_transpose(base).save(dst, "PNG")
                    results[idx] = True
        except Exception:
            pass
        return results

    def _eight_bit(self, im):
        """`im` in a mode that resizes smoothly and saves as an 8-bit PNG."""
        if im.mode.startswith("I"):
            # 16-bit gray: a plain convert() clips everything above 255 to white.
            exif = im.getexif()
            out = im.convert("I").point(lambda v: v * (1 / 257)).convert("L")
            out.info["exif"] = exif.tobytes()
            return out
        if im.mode in ("L", "RGB", "RGBA") and "transparency" not in im.info:
            return im
        return im.convert("RGBA")

    def close(self):
        pass


class ChainResizer:
    """Try each resizer in turn for the pictures the one before could not make."""

    def __init__(self, resizers):
        self.resizers = resizers

    def make(self, src, jobs, orient=1):
        results = [False] * len(jobs)
        for resizer in self.resizers:
            left = [i for i, ok in enumerate(results) if not ok]
            if not left:
                break
            for i, ok in zip(left, resizer.make(src, [jobs[i] for i in left], orient)):
                results[i] = ok
        return results

    def close(self):
        for resizer in self.resizers:
            resizer.close()


class NoResizer:
    def make(self, src, jobs, orient=1):
        return [False] * len(jobs)

    def close(self):
        pass


def pick_resizer():
    try:
        if sys.platform == "win32":
            return GdiPlus()
        if sys.platform == "darwin":
            if shutil.which("sips"):
                return CommandResizer("sips")
        else:
            for exe in ("magick", "convert"):
                found = shutil.which(exe)
                if found:
                    # An ImageMagick without a format, or with a tight policy, leaves it to Pillow.
                    try:
                        return ChainResizer([CommandResizer("magick", found), PillowResizer()])
                    except ImportError:
                        return CommandResizer("magick", found)
        return PillowResizer()
    except Exception:
        return NoResizer()


# ---------------------------------------------------------------- store helpers


def item_id(path, mtime_ns, size):
    raw = "%s|%d|%d" % (path, mtime_ns, size)
    return hashlib.sha1(raw.encode("utf-8", "surrogatepass")).hexdigest()[:16]


def norm_path(path):
    path = os.path.normpath(path)
    if len(path) > 1 and path[1] == ":":
        path = path[0].upper() + path[1:]
    return path


def is_network_path(path):
    return path.startswith("\\\\") or path.startswith("//")


def load_index(store):
    state = {"items": [], "events": {}, "bad": {}}
    try:
        with open(os.path.join(store, "index.json"), "r", encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError):
        return state
    if not isinstance(raw, dict):
        return state
    need = ("id", "kind", "terminal", "at", "name", "path", "w", "h", "bytes", "thumb", "view", "full")
    for it in raw.get("items") or []:
        if (
            isinstance(it, dict)
            and all(k in it for k in need)
            and isinstance(it["id"], str)
            and TERMINAL_RE.match(str(it["terminal"]))
            and STORE_FILE_RE.match(str(it["full"]))
            and STORE_FILE_RE.match(str(it["thumb"]))
            and STORE_FILE_RE.match(str(it["view"]))
        ):
            rec = {k: it[k] for k in need}
            if isinstance(it.get("store"), int) and it["store"] >= 0:
                rec["store"] = it["store"]
            state["items"].append(rec)
    ev = raw.get("events")
    if isinstance(ev, dict):
        state["events"] = {k: 1 for k in ev if isinstance(k, str)}
    bad = raw.get("bad")
    if isinstance(bad, dict):
        state["bad"] = {k: v for k, v in bad.items() if isinstance(k, str) and isinstance(v, (int, float))}
    return state


def write_json_atomic(path, data):
    tmp = "%s.%s.tmp" % (path, uuid.uuid4().hex[:8])
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, separators=(",", ":"))
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def acquire_lock(store, wait=LOCK_WAIT_SECONDS):
    path = os.path.join(store, ".lock")
    deadline = time.time() + wait
    while True:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.write(fd, str(os.getpid()).encode("ascii"))
            os.close(fd)
            return path
        except FileExistsError:
            pass
        except OSError:
            return None
        try:
            age = time.time() - os.stat(path).st_mtime
        except OSError:
            continue
        if age > LOCK_STALE_SECONDS:
            stale = "%s.stale-%s" % (path, uuid.uuid4().hex[:8])
            try:
                os.rename(path, stale)
            except OSError:
                continue
            try:
                fresh = time.time() - os.stat(stale).st_mtime <= LOCK_STALE_SECONDS
            except OSError:
                fresh = False
            if fresh:
                # We moved a lock that was just taken by someone else: put it back.
                try:
                    if not os.path.exists(path):
                        os.rename(stale, path)
                        continue
                except OSError:
                    pass
            try:
                os.remove(stale)
            except OSError:
                pass
            continue
        if time.time() >= deadline:
            return None
        time.sleep(0.05)


def release_lock(path):
    try:
        os.remove(path)
    except OSError:
        pass


# ---------------------------------------------------------------- planning


def stat_image(path):
    """Return os.stat_result for an acceptable image candidate, else None."""
    ext = os.path.splitext(path)[1].lower()
    if ext not in IMAGE_EXTS:
        return None
    try:
        st = os.stat(path)
    except OSError:
        return None
    if not os.path.isfile(path) or st.st_size <= 0 or st.st_size > MAX_FILE_BYTES:
        return None
    return st


def scan_events(state, event_dir, errors):
    """Return (prune_names, live_names, ready) where ready is [(name, stub or None)]."""
    entries = []
    try:
        with os.scandir(event_dir) as it:
            for e in it:
                if EVENT_RE.match(e.name) and e.is_file():
                    try:
                        entries.append((e.name, e.stat().st_mtime))
                    except OSError:
                        pass
    except OSError:
        return [], set(), []
    entries.sort(key=lambda x: (int(x[0].split("-", 1)[0]), x[0]))
    now = time.time()
    prune = []
    keep = []
    for name, mtime in entries:
        if now - mtime > EVENT_MAX_AGE_SECONDS:
            prune.append(name)
        else:
            keep.append((name, mtime))
    while len(keep) > EVENT_KEEP:
        prune.append(keep.pop(0)[0])
    live = {n for n, _ in keep}
    ready = []
    for name, mtime in keep:
        if name in state["events"]:
            continue
        rec = None
        try:
            with open(os.path.join(event_dir, name), "rb") as f:
                raw = f.read(8192)
            rec = json.loads(raw.decode("utf-8"))
        except (OSError, ValueError):
            rec = None
            if now - mtime < YOUNG_SECONDS:
                continue  # maybe still being written: next run
        stub = event_stub(rec, name, errors)
        if stub:
            stub["event"] = name
        ready.append((name, stub, mtime))
    return prune, live, ready


def event_name(value):
    """A display name from an event's own `name`: base name only, else None."""
    if not isinstance(value, str):
        return None
    base = re.split(r"[\\/]", value)[-1].strip()
    if not 1 <= len(base) <= 200 or base in (".", "..") or any(ord(c) < 32 or ord(c) == 127 for c in base):
        return None
    return base


def event_stub(rec, name, errors):
    if not isinstance(rec, dict):
        return None
    terminal = rec.get("terminal")
    path = rec.get("path")
    if not isinstance(terminal, str) or not TERMINAL_RE.match(terminal):
        return None
    if not isinstance(path, str) or not path or "\0" in path:
        return None
    if is_network_path(path):
        errors.append("event ignored: network path")
        return None
    if not os.path.isabs(path):
        return None
    path = norm_path(path)
    st = stat_image(path)
    if st is None:
        return None
    at = rec.get("at")
    if not isinstance(at, (int, float)) or isinstance(at, bool) or at <= 0:
        at = int(name.split("-", 1)[0])
    return {
        "id": item_id(path, st.st_mtime_ns, st.st_size),
        "kind": "pasted" if rec.get("kind") == "pasted" else "viewed",
        "terminal": terminal,
        "at": int(at),
        "name": event_name(rec.get("name")) or os.path.basename(path),
        "path": path,
        "bytes": st.st_size,
        "new": True,
    }


def scan_pastes(state, paste_dir, existing):
    stubs = []
    if not paste_dir:
        return stubs
    try:
        dirs = [e for e in os.scandir(paste_dir) if e.is_dir() and TERMINAL_RE.match(e.name)]
    except OSError:
        return stubs
    for d in dirs:
        try:
            files = list(os.scandir(d.path))
        except OSError:
            continue
        for e in files:
            if os.path.splitext(e.name)[1].lower() not in IMAGE_EXTS:
                continue
            try:
                if not e.is_file():
                    continue
                st = e.stat()
            except OSError:
                continue
            if st.st_size <= 0 or st.st_size > MAX_FILE_BYTES:
                continue
            path = norm_path(e.path)
            iid = item_id(path, st.st_mtime_ns, st.st_size)
            key = (d.name, iid)
            if existing.get(key, {}).get("kind") == "pasted" or ("%s/%s" % key) in state["bad"]:
                continue
            m = PASTE_NS_RE.match(e.name)
            at = int(m.group(1)) // 1_000_000 if m else int(st.st_mtime * 1000)
            stubs.append(
                {
                    "id": iid,
                    "kind": "pasted",
                    "terminal": d.name,
                    "at": at,
                    "name": e.name,
                    "path": path,
                    "bytes": st.st_size,
                    "new": True,
                }
            )
    return stubs


def apply_bounds(items):
    """Return (kept, dropped), both newest first."""
    ordered = sorted(items, key=lambda it: -it["at"])
    per = {}
    kept, dropped = [], []
    counted = set()
    total_bytes = 0
    for it in ordered:
        n = per.get(it["terminal"], 0)
        extra = 0 if it["id"] in counted else it.get("store", it["bytes"])
        if n >= PER_TERMINAL_MAX or len(kept) >= TOTAL_MAX or total_bytes + extra > STORE_MAX_BYTES:
            dropped.append(it)
            continue
        per[it["terminal"]] = n + 1
        counted.add(it["id"])
        total_bytes += extra
        kept.append(it)
    return kept, dropped


def signature(items):
    return sorted((it["terminal"], it["id"], it["at"], it["kind"]) for it in items)


def merge(items, stubs):
    """Fold stubs into copies of items; return (merged list, by-key dict)."""
    by_key = {(it["terminal"], it["id"]): dict(it) for it in items}
    for st in stubs:
        key = (st["terminal"], st["id"])
        cur = by_key.get(key)
        if cur is None:
            by_key[key] = dict(st)
            continue
        if st["kind"] == "pasted":
            cur["kind"] = "pasted"
        cur["at"] = max(cur["at"], st["at"])
    return list(by_key.values()), by_key


# ---------------------------------------------------------------- import


def import_file(store, src, iid, resizer):
    """Copy src into the store and make thumbnails; return the file fields."""
    last = None
    for attempt in range(2):
        try:
            return _import_once(store, src, iid, resizer)
        except Incomplete as exc:
            last = exc
            try:
                young = time.time() - os.stat(src).st_mtime < YOUNG_SECONDS
            except OSError:
                young = False
            if attempt == 0 and young:
                time.sleep(0.15)
                continue
            raise
    raise last  # pragma: no cover


def _import_once(store, src, iid, resizer):
    try:
        head = read_head(src)
    except OSError as exc:
        raise ImageError("unreadable file") from exc
    info = sniff(head)
    if info is None:
        raise Incomplete("not a readable image")
    if info[1] * info[2] > MAX_PIXELS or max(info[1], info[2]) > MAX_EDGE:
        raise ImageError("image too large in pixels")
    tmp = os.path.join(store, "%s%s.part" % (TMP_PREFIX, uuid.uuid4().hex[:12]))
    jobs_tmp = []
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as out, open(src, "rb") as inp:
            shutil.copyfileobj(inp, out, 1024 * 1024)
        size = os.path.getsize(tmp)
        info = sniff(read_head(tmp))
        if info is None or size <= 0 or size > MAX_FILE_BYTES:
            raise Incomplete("not a readable image")
        kind, w, h = info
        if w * h > MAX_PIXELS or max(w, h) > MAX_EDGE:
            raise ImageError("image too large in pixels")
        if kind == "png" and not png_complete(tmp, size):
            raise Incomplete("incomplete png")
        orient = orientation(read_head(tmp))
        if orient >= 5:
            w, h = h, w
        full = "%s.%s" % (iid, kind)
        os.replace(tmp, os.path.join(store, full))
        edge = max(w, h)
        thumb = view = full
        wanted = []
        if edge > THUMB_EDGE:
            wanted.append(("thumb", "%s.thumb.png" % iid, THUMB_EDGE))
        if edge > VIEW_EDGE:
            wanted.append(("view", "%s.view.png" % iid, VIEW_EDGE))
        if wanted:
            jobs = []
            for _, name, e in wanted:
                t = os.path.join(store, "%s%s.part" % (TMP_PREFIX, uuid.uuid4().hex[:12]))
                jobs_tmp.append(t)
                jobs.append((t, e))
            try:
                results = resizer.make(os.path.join(store, full), jobs, orient)
            except Exception:
                results = [False] * len(jobs)
            if not all(results):
                # A young file may have been cut: retry once through Incomplete.
                try:
                    young = time.time() - os.stat(src).st_mtime < YOUNG_SECONDS
                except OSError:
                    young = False
                if young:
                    raise Incomplete("resize failed on a file that may still be written")
            for (label, name, _), ok, t in zip(wanted, results, jobs_tmp):
                if ok and os.path.isfile(t) and os.path.getsize(t) > 0:
                    os.replace(t, os.path.join(store, name))
                    if label == "thumb":
                        thumb = name
                    else:
                        view = name
        used = 0
        for name in {full, thumb, view}:
            try:
                used += os.path.getsize(os.path.join(store, name))
            except OSError:
                pass
        return {"w": w, "h": h, "bytes": size, "thumb": thumb, "view": view, "full": full, "store": used}
    finally:
        for t in [tmp] + jobs_tmp:
            try:
                os.remove(t)
            except OSError:
                pass


def remove_unused_files(store, dropped_items, kept_items):
    used = set()
    for it in kept_items:
        used.update((it["full"], it["thumb"], it["view"]))
    for it in dropped_items:
        for name in (it["full"], it["thumb"], it["view"]):
            if name not in used and STORE_FILE_RE.match(name):
                try:
                    os.remove(os.path.join(store, name))
                except OSError:
                    pass
                used.add(name)


def stale_copies(event_dir, processed, pruned):
    """Paths of the plugin's private picture copies that may go now.

    A copy goes when it is over 24 h old, when its event was pruned, or when
    it is over 10 minutes old and its event is in `processed`. Only names the
    plugin writes, directly in the event folder.
    """
    out = []
    if not event_dir:
        return out
    now = time.time()
    try:
        with os.scandir(event_dir) as it:
            for e in it:
                m = COPY_RE.match(e.name)
                if not m or not e.is_file(follow_symlinks=False):
                    continue
                try:
                    age = now - e.stat(follow_symlinks=False).st_mtime
                except OSError:
                    continue
                event = m.group(1) + ".json"
                if (
                    age > EVENT_MAX_AGE_SECONDS
                    or event in pruned
                    or (age > COPY_DONE_SECONDS and event in processed)
                ):
                    out.append(e.path)
    except OSError:
        pass
    return out


def clean_tmp(store):
    now = time.time()
    try:
        with os.scandir(store) as it:
            for e in it:
                if e.name.startswith(TMP_PREFIX) or ".lock.stale-" in e.name or e.name.endswith(".tmp"):
                    try:
                        if now - e.stat().st_mtime > 600:
                            os.remove(e.path)
                    except OSError:
                        pass
    except OSError:
        pass


# ---------------------------------------------------------------- main flow


def make_output(state, paste_dir, event_dir, errors, more=False):
    items = sorted(
        ({k: v for k, v in it.items() if k != "store"} for it in state["items"]),
        key=lambda it: -it["at"],
    )
    return {
        "version": VERSION,
        "paste_dir": paste_dir if paste_dir and os.path.isdir(paste_dir) else None,
        "event_dir": event_dir,
        "plugin": plugin_state(),
        "items": items,
        "errors": errors,
        "more": more,
    }


def plan(state, paste_dir, event_dir, errors):
    prune, live, ready = scan_events(state, event_dir, errors) if event_dir else ([], set(), [])
    existing = {(it["terminal"], it["id"]): it for it in state["items"]}
    stubs = [s for _, s, _ in ready if s]
    ev_by_key = {}
    for name, st, mt in ready:
        if st:
            ev_by_key.setdefault((st["terminal"], st["id"]), []).append((name, mt))
    stubs += scan_pastes(state, paste_dir, existing)
    merged, by_key = merge(state["items"], stubs)
    kept, dropped = apply_bounds(merged)
    new_events = {n: 1 for n in state["events"] if n in live}
    for name, _, _ in ready:
        new_events[name] = 1
    work = (
        bool(prune)
        or bool(ready)
        or new_events.keys() != state["events"].keys()
        or signature(kept) != signature(state["items"])
        or bool(dropped and any((d["terminal"], d["id"]) in existing for d in dropped))
        or bool(stale_copies(event_dir, state["events"], ()))
    )
    return {
        "prune": prune,
        "kept": kept,
        "dropped": dropped,
        "events": new_events,
        "work": work,
        "existing": existing,
        "ev_by_key": ev_by_key,
    }


def run(store, paste_dir=None, event_dir=None, resizer=None, lock_wait=LOCK_WAIT_SECONDS,
        budget=IMPORT_BUDGET_SECONDS, write_every=WRITE_EVERY):
    errors = []
    store = os.path.abspath(store)
    if event_dir:
        try:
            makedirs_private(event_dir)
        except OSError:
            errors.append("cannot create the event folder")
    if not os.path.isdir(store):
        try:
            makedirs_private(store)
        except OSError:
            errors.append("cannot create the store folder")
            return make_output({"items": []}, paste_dir, event_dir, errors)

    state = load_index(store)
    p = plan(state, paste_dir, event_dir, errors)
    if not p["work"]:
        return make_output(state, paste_dir, event_dir, errors)

    lock = acquire_lock(store, lock_wait)
    if not lock:
        return make_output(state, paste_dir, event_dir, errors)
    own_resizer = resizer is None
    try:
        errors = []
        state = load_index(store)
        p = plan(state, paste_dir, event_dir, errors)
        if not p["work"]:
            return make_output(state, paste_dir, event_dir, errors)
        bad = dict(state["bad"])
        final = []
        done_files = {}
        for it in state["items"]:
            done_files.setdefault(it["id"], it)
        ev_by_key = p["ev_by_key"]
        new_keys = {(it["terminal"], it["id"]) for it in p["kept"] if it.get("new")}
        pending = set(new_keys)  # event keys whose import is unresolved
        transient = set()
        dropped_old = [d for d in p["dropped"] if not d.get("new")]
        deadline = time.monotonic() + budget
        imported = 0
        last_written = 0
        more = False

        def events_now():
            ev = dict(p["events"])
            now = time.time()
            for key, names in ev_by_key.items():
                if key not in pending and key not in transient:
                    continue
                for name, mt in names:
                    if key in transient and key not in pending and now - mt >= EVENT_RETRY_SECONDS:
                        continue
                    ev.pop(name, None)
            return ev

        def write_index(items):
            index = {"v": 1, "items": sorted(items, key=lambda it: -it["at"]), "events": events_now(), "bad": bad}
            write_json_atomic(os.path.join(store, "index.json"), index)

        kept = p["kept"]
        for pos, it in enumerate(kept):
            if not it.get("new"):
                final.append(it)
                continue
            key = (it["terminal"], it["id"])
            fields = done_files.get(it["id"])
            if fields is None:
                if imported > 0 and time.monotonic() >= deadline:
                    more = True
                    continue  # not reached: picked up by the next run
                if resizer is None:
                    resizer = pick_resizer()
                try:
                    fields = dict(import_file(store, it["path"], it["id"], resizer))
                    done_files[it["id"]] = fields
                    imported += 1
                except ImageError as exc:
                    errors.append("%s: %s" % (it["name"][:60], str(exc)[:80]))
                    try:
                        young = time.time() - os.stat(it["path"]).st_mtime < YOUNG_SECONDS
                    except OSError:
                        young = False
                    if young:
                        transient.add(key)
                    else:
                        bad["%s/%s" % key] = int(time.time())
                    pending.discard(key)
                    continue
                except OSError as exc:
                    errors.append("%s: %s" % (it["name"][:60], exc.__class__.__name__))
                    transient.add(key)
                    pending.discard(key)
                    continue
            pending.discard(key)
            rec = {k: it[k] for k in ("id", "kind", "terminal", "at", "name", "path")}
            for k in ("w", "h", "bytes", "thumb", "view", "full"):
                rec[k] = fields[k]
            rec["store"] = fields.get("store", fields["bytes"])
            final.append(rec)
            if write_every and imported and imported % write_every == 0 and imported != last_written:
                last_written = imported
                rest = [x for x in kept[pos + 1:] if not x.get("new")]
                write_index(final + rest + dropped_old)
        if len(bad) > BAD_MAX:
            bad = dict(sorted(bad.items(), key=lambda kv: kv[1])[-BAD_MAX:])
        final.sort(key=lambda it: -it["at"])
        write_index(final)
        final_keys = {(x["terminal"], x["id"]) for x in final}
        gone = [x for x in state["items"] if (x["terminal"], x["id"]) not in final_keys]
        remove_unused_files(store, gone, final)
        for name in p["prune"]:
            try:
                os.remove(os.path.join(event_dir, name))
            except OSError:
                pass
        # The index is written: the plugin's picture copies of events it
        # records (or that are gone) are not needed any more.
        for path in stale_copies(event_dir, events_now(), set(p["prune"])):
            try:
                os.remove(path)
            except OSError:
                pass
        clean_tmp(store)
        state["items"] = final
        return make_output(state, paste_dir, event_dir, errors, more)
    finally:
        release_lock(lock)
        if own_resizer and resizer is not None:
            try:
                resizer.close()
            except Exception:
                pass


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--store", required=True)
    ap.add_argument("--paste-dir", default=None)
    ap.add_argument("--event-dir", default=None)
    args = ap.parse_args(argv)
    paste_dir = args.paste_dir or default_paste_dir()
    event_dir = args.event_dir or default_event_dir()
    try:
        out = run(args.store, paste_dir, event_dir)
    except Exception as exc:  # the mod must always get JSON
        out = {
            "version": VERSION,
            "paste_dir": paste_dir if paste_dir and os.path.isdir(paste_dir) else None,
            "event_dir": event_dir,
            "items": [],
            "errors": ["scan failed: %s" % exc.__class__.__name__],
            "more": False,
        }
        try:
            kept = load_index(os.path.abspath(args.store))["items"]
            out["items"] = sorted(
                ({k: v for k, v in it.items() if k != "store"} for it in kept),
                key=lambda it: -it["at"],
            )
        except Exception:
            pass
    sys.stdout.write(json.dumps(out, ensure_ascii=True))
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
