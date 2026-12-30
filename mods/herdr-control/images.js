// Pasted and agent-viewed images: the live source (scan.py runs and folder watches) plus pure helpers.
//
// The scanner copies new images into the store under the app folder and prints one JSON object.
// This module validates that object, keeps the result in shared("herdr-control.images"), and offers the
// helpers the Images screen, the rail card and the viewer share.

import { appHome, checking, exec, setShared, shared, watchFolder } from "herdr";
import { PYTHON_CANDIDATES, shouldRunCollector } from "./collector.js";
import { DEMO_IMAGE_DIR, getDemoData } from "./demo.js";
import { isDemo } from "./demo-mode.js";
import { machineFromAddress } from "./data.js";

export const IMAGES_KEY = "herdr-control.images";
export const IMAGES_SCHEMA = 1;
export const MAX_IMAGES = 200;
export const PAGE_SIZE = 60;
export const LIVE_IMAGE_DIR = "data/herdr-control/images";
export const HIDDEN_LINE = "Images are hidden in streaming mode";
export const PLUGIN_HINT = "Pasted image missing? Install herdr-images (see README), then /reload-plugins.";
export const PLUGIN_MISSING_HINT = "herdr-images is not installed. Install it (see README), then /reload-plugins.";
export const PLUGIN_INSTALLED_HINT = "Pasted image missing? Run /reload-plugins in this Claude session.";

const SCAN_SCRIPT = "mods/herdr-control/images/scan.py";
const SCAN_TIMEOUT_MS = 30000;
const MAX_TEXT = 200;
const HEX_ID = /^[0-9a-f]{16}$/;
const STORE_FILE = /^[0-9a-f]{16}(?:\.(?:thumb|view))?\.[A-Za-z0-9]{2,5}$/;
const TERMINAL_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const KINDS = ["pasted", "viewed"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------------------------------------------------------------------------
// Validation

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isCount = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;

function cleanText(value, max = MAX_TEXT) {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  return text && text.length <= max ? text : null;
}

/** One scanner item, or null. Keeps only known fields; file names must be plain store names. */
export function validateImageItem(value) {
  if (!isObject(value)) return null;
  const { id, kind } = value;
  if (typeof id !== "string" || !HEX_ID.test(id) || !KINDS.includes(kind)) return null;
  const terminal = value.terminal === null ? null : cleanText(value.terminal, 64);
  if (value.terminal !== null && (terminal === null || !TERMINAL_ID.test(terminal))) return null;
  const name = typeof value.name === "string" ? cleanText(value.name.slice(0, MAX_TEXT)) : null;
  const path = cleanText(value.path, 1024);
  if (!name || !path || !Number.isFinite(value.at) || value.at <= 0) return null;
  if (!isCount(value.w, 100000) || !isCount(value.h, 100000) || !isCount(value.bytes, 2 ** 40)) return null;
  if (value.w < 1 || value.h < 1) return null;
  const files = {};
  for (const field of ["thumb", "view", "full"]) {
    const file = value[field];
    if (typeof file !== "string" || !STORE_FILE.test(file) || !file.startsWith(id)) return null;
    files[field] = file;
  }
  return {
    id, kind, terminal, at: Math.floor(value.at), name, path,
    w: Math.floor(value.w), h: Math.floor(value.h), bytes: Math.floor(value.bytes), ...files,
  };
}

/** What the scanner knows about the Claude Code plugin: "installed", "missing", or null (unknown). */
const pluginState = (value) => (value === "installed" || value === "missing" ? value : null);

function sortNewest(items) {
  return items.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The scanner's output with bad items dropped, newest first, at most MAX_IMAGES; null when unusable. */
export function validateScan(value) {
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.items)) return null;
  const dir = (field) => (value[field] === null || value[field] === undefined ? null : cleanText(value[field], 1024));
  const seen = new Set();
  const items = [];
  for (const raw of value.items.slice(0, MAX_IMAGES * 2)) {
    const item = validateImageItem(raw);
    if (item && !seen.has(imageKey(item))) {
      seen.add(imageKey(item));
      items.push(item);
    }
  }
  const errors = Array.isArray(value.errors)
    ? value.errors.map((text) => cleanText(String(text ?? ""), 400) ?? String(text ?? "").slice(0, 120)).filter(Boolean)
    : [];
  return {
    pasteDir: dir("paste_dir"),
    eventDir: dir("event_dir"),
    items: sortNewest(items).slice(0, MAX_IMAGES),
    error: errors[0] ? errors[0].slice(0, 120) : null,
    plugin: pluginState(value.plugin),
    // true: the scanner's time budget ended, more files wait for another run.
    more: value.more === true,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers

/** The name shown for a picture: generated paste names (Herdr's, and the Claude Code plugin's copies) read "Pasted image". */
export function displayName(item) {
  const name = item?.name ?? "";
  return /^(herdr-paste-\d+(\.[A-Za-z0-9]+)?|claude-paste-\d+-[0-9a-f]{8}\.[A-Za-z0-9]+)$/.test(name) ? "Pasted image" : name || "—";
}

/** How many cards of at least `minCard` px fit a row of `width` px, and the card width that fills it. */
export function gridColumns(width, minCard = 188, gap = 10) {
  if (!(width > 0)) return { cols: 0, card: minCard };
  const cols = Math.max(1, Math.floor((width + gap) / (minCard + gap)));
  return { cols, card: Math.floor((width - gap * (cols - 1)) / cols) };
}

/** The one key of a picture: the scanner keeps the same file seen in two terminals as two items. */
export const imageKey = (item) => `${item?.terminal ?? ""}/${item?.id ?? ""}`;

/** Items of one terminal address, order kept (newest first). */
export function imagesFor(items, terminal) {
  if (!terminal) return [];
  return (items ?? []).filter((item) => item && item.terminal === terminal);
}

export function splitByKind(items) {
  const list = items ?? [];
  return {
    pasted: list.filter((item) => item.kind === "pasted"),
    viewed: list.filter((item) => item.kind === "viewed"),
  };
}

/** Groups in order of their newest item: [{ terminal, items }]. */
export function groupByTerminal(items) {
  const groups = new Map();
  for (const item of items ?? []) {
    const key = item.terminal ?? "";
    if (!groups.has(key)) groups.set(key, { terminal: item.terminal ?? null, items: [] });
    groups.get(key).items.push(item);
  }
  return [...groups.values()];
}

/** HH:MM for today, `D Mon HH:MM` for another day. */
export function timeLabel(at, now = new Date()) {
  if (!Number.isFinite(at)) return "—";
  const date = new Date(at);
  const hhmm = String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return sameDay ? hhmm : `${date.getDate()} ${MONTHS[date.getMonth()]} ${hhmm}`;
}

export function sizeLabel(w, h) {
  return Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 ? `${w}×${h}` : "—";
}

/** Store path of one file of an item, relative to the app folder; null for anything but a plain name. */
export function imagePath(item, field = "thumb") {
  const file = item?.[field];
  if (typeof file !== "string" || !file || /[\\/]/.test(file) || file.includes("..")) return null;
  // Only the synthetic demo items carry `base`, and only the shipped folder is accepted.
  return `${item.base === DEMO_IMAGE_DIR ? DEMO_IMAGE_DIR : LIVE_IMAGE_DIR}/${file}`;
}

/** Compare selection: at most two ids; a third replaces the older one; picking a chosen id removes it. */
export function toggleCompare(selected, id) {
  const list = (selected ?? []).filter((entry) => entry !== id);
  if (list.length !== (selected ?? []).length) return list;
  return [...list, id].slice(-2);
}

/** Pictures chosen for compare that still exist, in the chosen order. */
export function compareItems(items, ids) {
  const byId = new Map((items ?? []).map((item) => [imageKey(item), item]));
  return (ids ?? []).map((id) => byId.get(id)).filter(Boolean);
}

/** How many cards of each section fit in `limit`, sharing it fairly when both are long. */
export function sectionLimits(pastedCount, viewedCount, limit = PAGE_SIZE) {
  const half = Math.floor(limit / 2);
  const pasted = Math.min(pastedCount, limit - Math.min(viewedCount, half));
  const viewed = Math.min(viewedCount, limit - pasted);
  return { pasted, viewed };
}

/** The id `delta` places along the list (clamped, no wrap); the same id when it is not listed. */
export function stepImage(items, id, delta) {
  const list = items ?? [];
  const at = list.findIndex((item) => imageKey(item) === id);
  if (at === -1) return id;
  return imageKey(list[Math.max(0, Math.min(list.length - 1, at + delta))]);
}

/** The picture fitted in a box, never above `maxScale` times its own size. */
export function fitBox(w, h, boxW, boxH, maxScale = 1) {
  if (!(w > 0 && h > 0 && boxW > 0 && boxH > 0)) return { w: 0, h: 0, scale: 0 };
  const scale = Math.min(boxW / w, boxH / h, maxScale);
  return { w: Math.round(w * scale), h: Math.round(h * scale), scale };
}

/** Two pictures at the SAME displayed height: the pair as large as fits (captions take `captionH`). */
export function sideBySide(a, b, areaW, areaH, { gap = 16, captionH = 44 } = {}) {
  if (!a || !b || !(areaW > 0 && areaH > 0)) return { h: 0, wA: 0, wB: 0 };
  const ratioA = a.w / a.h;
  const ratioB = b.w / b.h;
  const maxH = Math.max(0, areaH - captionH);
  const h = Math.max(0, Math.min(maxH, (areaW - gap) / (ratioA + ratioB)));
  return { h: Math.floor(h), wA: Math.floor(h * ratioA), wB: Math.floor(h * ratioB) };
}

/** `view` while it is sharp enough for the displayed size, `full` otherwise. Sizes in logical px. */
export function pickFile(item, displayW, displayH, zoom = 1) {
  if (!item) return "full";
  if (item.view === item.full) return "full";
  const longest = Math.max(displayW, displayH) * (zoom > 0 ? zoom : 1);
  const viewEdge = Math.min(1600, Math.max(item.w, item.h));
  return longest <= viewEdge ? "view" : "full";
}

/** True for an address that belongs to another machine (`machine/terminal`). */
export const isRemoteTerminal = (address) => machineFromAddress(address) !== null;

/** A short name of a terminal: program and space/tab when Herdr still knows it, else a closed-terminal note. */
export function terminalLabel(address, { agentsList = [], terminalsList = [] } = {}) {
  if (!address) return "Unknown terminal";
  const agent = (agentsList ?? []).find((entry) => entry && entry.address === address);
  if (agent) {
    const where = [agent.space_name, agent.tab_name].filter(Boolean).join(" / ");
    return [agent.program?.name || agent.app || "Agent", where].filter(Boolean).join(" · ");
  }
  const term = (terminalsList ?? []).find((entry) => entry && entry.address === address);
  if (term) return [term.program?.name || "Terminal", term.name || term.title].filter(Boolean).join(" · ");
  return "closed terminal";
}

const isClaudeProgram = (entry) => {
  const key = String(entry?.program?.key ?? "").toLowerCase();
  const name = String(entry?.program?.name ?? "").toLowerCase();
  return key === "claude" || name === "claude" || name === "claude code";
};

/** True for a path inside the plugin's `image-events` folder (either separator). */
const inEventFolder = (path) => typeof path === "string" && /(^|[\\/])image-events[\\/]/.test(path);

/**
 * The one-line hint about the Claude Code plugin, or null. Shown for a focused local terminal that runs Claude Code
 * and has no picture the plugin reported yet (a `viewed` item, or a pasted copy from `image-events`; Herdr's own
 * pastes do not count). Never shown in streaming mode. `plugin` is the scanner's answer and picks the wording.
 */
export function pluginHint({ terminal, items, agentsList, terminalsList, streaming, plugin = null } = {}) {
  if (streaming || !terminal || isRemoteTerminal(terminal)) return null;
  const runsClaude = [...(agentsList ?? []), ...(terminalsList ?? [])]
    .some((entry) => entry && entry.address === terminal && isClaudeProgram(entry));
  if (!runsClaude) return null;
  const reported = imagesFor(items, terminal).some((item) => item.kind === "viewed" || inEventFolder(item.path));
  if (reported) return null;
  return plugin === "missing" ? PLUGIN_MISSING_HINT : plugin === "installed" ? PLUGIN_INSTALLED_HINT : PLUGIN_HINT;
}

/**
 * The empty state of a terminal whose Claude Code has no picture yet, from `pluginHint`'s answer: it names the
 * missing plugin as the reason instead of asking for a paste that would not show. Null without a hint.
 */
export function pluginEmptyState(hint) {
  if (!hint) return null;
  if (hint === PLUGIN_INSTALLED_HINT) {
    return {
      title: "No images in this terminal",
      description: "A pasted image appears when its prompt is sent. If it does not, run /reload-plugins in this Claude session.",
    };
  }
  const missing = hint === PLUGIN_MISSING_HINT;
  return {
    title: missing ? "Images plugin not installed" : "No images in this terminal",
    description: `Claude Code images appear here only with the herdr-images plugin. Install it (see README)${
      missing ? "" : " if it is missing"}, then run /reload-plugins in open Claude sessions.`,
  };
}

// ---------------------------------------------------------------------------
// Stored state

/** What the screens draw: demo fixtures in demo mode, else the validated shared snapshot. */
export function imagesSnapshot() {
  if (isDemo()) return getDemoData().images;
  const data = shared(IMAGES_KEY);
  if (!isObject(data) || data.schema !== IMAGES_SCHEMA || !Array.isArray(data.items)) {
    return { schema: IMAGES_SCHEMA, items: [], error: null, plugin: null };
  }
  return {
    schema: IMAGES_SCHEMA,
    items: data.items,
    error: typeof data.error === "string" ? data.error : null,
    plugin: pluginState(data.plugin),
  };
}

// ---------------------------------------------------------------------------
// Live source

/** True when this copy of the mod owns the scan: the same rule as the collector. */
export const shouldRunImages = shouldRunCollector;

export function startImages(part, cx) {
  if (checking() || isDemo() || !shouldRunImages(part)) return null;

  const script = `${appHome()}/${SCAN_SCRIPT}`;
  const store = `${appHome()}/${LIVE_IMAGE_DIR}`;
  const watched = new Set();
  let dirs = { paste: null, event: null };
  let remembered = null;
  let running = false;
  let again = false;
  let scanned = false;
  let failed = false;
  let lastKey = JSON.stringify(shared(IMAGES_KEY) ?? null);

  function publish(items, error, plugin = imagesSnapshot().plugin) {
    const next = { schema: IMAGES_SCHEMA, items, error, plugin };
    const key = JSON.stringify(next);
    if (key === lastKey) return;
    lastKey = key;
    setShared(IMAGES_KEY, next);
  }

  function keepItems() {
    return imagesSnapshot().items;
  }

  async function runPython(candidate) {
    const argv = [...candidate.prefix, "-I", script, "--store", store];
    const res = await exec(candidate.cmd, argv, { timeout: SCAN_TIMEOUT_MS });
    if (!res || res.code !== 0) return { ok: false };
    try {
      return { ok: true, result: validateScan(JSON.parse(String(res.stdout ?? "").trim())) };
    } catch {
      return { ok: true, result: null };
    }
  }

  async function scanOnce(taskCx) {
    const candidates = remembered
      ? [remembered, ...PYTHON_CANDIDATES.filter((entry) => entry.id !== remembered.id)]
      : PYTHON_CANDIDATES;
    let unavailable = true;
    for (const candidate of candidates) {
      if (isDemo()) return;
      let attempt;
      try {
        attempt = await runPython(candidate);
      } catch {
        if (remembered && candidate.id === remembered.id) remembered = null;
        continue;
      }
      if (isDemo()) return;
      if (!attempt.ok) continue;
      unavailable = false;
      remembered = candidate;
      if (!attempt.result) {
        failed = true;
        publish(keepItems(), "Image scan returned unusable data");
        return;
      }
      failed = false;
      scanned = true;
      dirs = { paste: attempt.result.pasteDir, event: attempt.result.eventDir };
      const known = new Set(keepItems().map(imageKey));
      const fresh = attempt.result.items.some((item) => !known.has(imageKey(item)));
      publish(attempt.result.items, attempt.result.error, attempt.result.plugin);
      // More files wait: run again at once, but only while runs keep bringing new pictures.
      if (attempt.result.more && fresh) again = true;
      armWatches(taskCx);
      return;
    }
    if (unavailable) {
      failed = true;
      publish(keepItems(), "Python unavailable");
    }
  }

  async function runLoop(taskCx) {
    try {
      do {
        again = false;
        await scanOnce(taskCx);
      } while (again && !isDemo());
    } finally {
      running = false;
    }
  }

  function trigger(taskCx) {
    if (isDemo()) return;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      taskCx.spawn((runCx) => runLoop(runCx));
    } catch {
      running = false;
    }
  }

  function watch(dir, taskCx) {
    if (!dir || watched.has(dir)) return;
    watched.add(dir);
    taskCx.spawn(async (watchCx) => {
      try {
        for (;;) {
          const paths = await watchFolder(dir);
          // An empty batch means the watch was released: stop and let the timer re-arm it.
          if (isDemo() || !Array.isArray(paths) || paths.length === 0) return;
          trigger(watchCx);
        }
      } catch {
        // The watch was rejected (missing folder, too many folders): retried on the timer.
      } finally {
        watched.delete(dir);
      }
    });
  }

  function armWatches(taskCx) {
    watch(dirs.event, taskCx);
    watch(dirs.paste, taskCx);
  }

  // Called from the existing 30 s timer: re-scan only when something is not in place.
  function retry(tickCx) {
    if (isDemo() || running) return;
    const missing = [dirs.event, dirs.paste].some((dir) => !dir || !watched.has(dir));
    if (!scanned || failed || missing) trigger(tickCx);
  }

  trigger(cx);
  return { trigger, retry };
}
