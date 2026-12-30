// Tests for the images source (scan validation, runs, watches) and the pure helpers.
// Run with: node --test mods/herdr-control/images.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") return { url: "herdr://stub", shortCircuit: true };
    if (specifier === "gpui-kit" || specifier === "gpui-base") return { url: "gpui://stub", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "gpui://stub") {
      return {
        format: "module",
        source: `
          export class View {}
          function element(extra = {}) {
            const result = { content: [], actions: {}, labels: [], layout: {}, ...extra };
            const proxy = new Proxy(result, {
              get(target, name) {
                if (name in target) return target[name];
                if (name === "then" || typeof name !== "string") return undefined;
                return (...args) => {
                  if (name === "child") target.content.push(args[0]);
                  else if (name === "children") target.content.push(...args[0]);
                  else if (name === "when") { if (args[0]) args[1](proxy); }
                  else if (name === "id") target.elementId = args[0];
                  else if (name === "tooltip" || name === "accessibility_label") {
                    if (typeof args[0] === "string") target.labels.push(args[0]);
                  } else if (name.startsWith("on_")) target.actions[name] = args.at(-1);
                  else target.layout[name] = args[0];
                  return proxy;
                };
              },
            });
            return proxy;
          }
          export const div = () => element(), h_flex = div, v_flex = div, svg = div;
          export const image = (path) => element({ imagePath: path });
          export const Switch = { new: div };
          export const Scrollbar = { new: () => element(), vertical: () => element() };
          export const ScrollHandle = { new: () => ({}) };
        `,
        shortCircuit: true,
      };
    }
    if (url === "herdr://stub") {
      return {
        format: "module",
        source: `
          export const state = new Map();
          export const control = { exec: null, watchers: [], checking: false, execCalls: [] };
          export const fonts = () => [];
          export const settings = () => ({ zoom: 1 });
          export const machines = () => [];
          export const shared = (key) => state.get(key);
          export const setShared = (key, value) => state.set(key, value);
          export const checking = () => control.checking;
          export const appHome = () => "/app-home";
          export const layout = () => state.get("test.layout") ?? {};
          export const run = () => null;
          export const hc = () => null;
          export const openOverlay = () => null;
          export const exec = (...args) => { control.execCalls.push(args); return control.exec(...args); };
          export const watchFolder = (dir) => new Promise((resolve, reject) => control.watchers.push({ dir, resolve, reject }));
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const images = await import("./images.js");
const { state, control } = await import("herdr");
const { setDemo, isDemo } = await import("./demo-mode.js");
const { getDemoData, DEMO_IMAGE_DIR } = await import("./demo.js");
const { renderImages } = await import("./screens/images.js");
const { renderImageViewer } = await import("./screens/image-viewer.js");
const { renderAside } = await import("./screens/aside.js");
const palette = await import("./palette.js");
const ui = await import("./ui.js");
const { STREAM_KEY } = await import("./mask.js");

const {
  IMAGES_KEY, MAX_IMAGES, validateScan, validateImageItem, imagesFor, splitByKind, groupByTerminal, timeLabel,
  sizeLabel, imagePath, toggleCompare, compareItems, sectionLimits, fitBox, sideBySide, pickFile, stepImage,
  terminalLabel, startImages, imagesSnapshot, isRemoteTerminal, pluginHint, PLUGIN_HINT,
  PLUGIN_MISSING_HINT, PLUGIN_INSTALLED_HINT, pluginEmptyState,
} = images;

const hex = (n) => n.toString(16).padStart(16, "0");

function rawItem(n, over = {}) {
  const id = hex(n);
  return {
    id, kind: "pasted", terminal: "t5c2", at: 1795663749286 + n, name: `shot${n}.png`, path: `/x/shot${n}.png`,
    w: 2560, h: 1440, bytes: 1234, thumb: `${id}.thumb.png`, view: `${id}.view.png`, full: `${id}.png`, ...over,
  };
}

const scanOutput = (items, over = {}) => ({
  version: 1, paste_dir: "/state/files", event_dir: "/cache/image-events", items, errors: [], ...over,
});

function renderedText(element) {
  if (typeof element === "string") return element;
  return [...(element?.labels ?? []), ...(element?.content ?? []).map(renderedText)].join("\n");
}

function collect(element, pick, out = []) {
  if (!element || typeof element === "string") return out;
  if (pick(element)) out.push(element);
  for (const child of element.content ?? []) collect(child, pick, out);
  return out;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("validateScan keeps good items newest first and drops anything unsafe", () => {
  const good = rawItem(1);
  const newer = rawItem(2);
  const bad = [
    null,
    "text",
    rawItem(3, { id: "XYZ" }),
    rawItem(4, { kind: "other" }),
    rawItem(5, { thumb: "../x.png" }),
    rawItem(6, { full: "a/b.png" }),
    rawItem(7, { view: `${hex(99)}.view.png` }),
    rawItem(8, { w: NaN }),
    rawItem(9, { h: 0 }),
    rawItem(10, { at: Infinity }),
    rawItem(11, { terminal: "a/b" }),
    rawItem(12, { name: "" }),
    rawItem(13, { bytes: -1 }),
    rawItem(14, { thumb: `${hex(14)}.thumb.png/` }),
    rawItem(15, { path: 7 }),
  ];
  const result = validateScan(scanOutput([good, ...bad, newer, rawItem(1)]));
  assert.deepEqual(result.items.map((item) => item.id), [hex(2), hex(1)], "newest first, duplicates and bad items dropped");
  assert.equal(result.pasteDir, "/state/files");
  assert.equal(result.eventDir, "/cache/image-events");
  assert.equal(Object.hasOwn(result.items[0], "base"), false);
  assert.equal(validateScan(scanOutput([good], { paste_dir: null })).pasteDir, null);
  const twice = validateScan(scanOutput([rawItem(1, { terminal: "t1" }), rawItem(1, { terminal: "t2" }), rawItem(1, { terminal: "t1" })]));
  assert.deepEqual(twice.items.map(images.imageKey).sort(), [`t1/${hex(1)}`, `t2/${hex(1)}`], "one file in two terminals is two items");
  assert.equal(validateImageItem(rawItem(1, { name: "n".repeat(500) })).name.length, 200, "long names are shortened, not dropped");
  assert.ok(validateImageItem(rawItem(1, { terminal: "t".repeat(64) })));
  assert.equal(validateImageItem(rawItem(1, { terminal: "t".repeat(65) })), null);
  assert.equal(validateScan({ version: 2, items: [] }), null);
  assert.equal(validateScan({ version: 1, items: "x" }), null);
  assert.equal(validateScan(null), null);
  assert.equal(validateImageItem(rawItem(1, { terminal: null })).terminal, null);
});

test("validateScan caps the list and shortens the first error", () => {
  const many = Array.from({ length: MAX_IMAGES + 50 }, (_, i) => rawItem(i + 1));
  const result = validateScan(scanOutput(many, { errors: ["e".repeat(500), "second"] }));
  assert.equal(result.items.length, MAX_IMAGES);
  assert.ok(result.error.length <= 120);
});

test("imagePath only builds plain store names and the shipped demo folder", () => {
  const live = validateImageItem(rawItem(1));
  assert.equal(imagePath(live, "thumb"), `data/herdr-control/images/${hex(1)}.thumb.png`);
  assert.equal(imagePath(live, "full"), `data/herdr-control/images/${hex(1)}.png`);
  assert.equal(imagePath({ ...live, thumb: "a/b.png" }, "thumb"), null);
  assert.equal(imagePath({ ...live, thumb: "a\\b.png" }, "thumb"), null);
  assert.equal(imagePath({ ...live, thumb: ".." }, "thumb"), null);
  assert.equal(imagePath({ ...live, thumb: "" }, "thumb"), null);
  assert.equal(imagePath({ ...live, base: "elsewhere" }, "thumb"), `data/herdr-control/images/${hex(1)}.thumb.png`);
  assert.equal(imagePath({ thumb: "x.svg", base: DEMO_IMAGE_DIR }), `${DEMO_IMAGE_DIR}/x.svg`);
  assert.equal(imagePath(null), null);
});

test("list helpers filter, split and group by terminal", () => {
  const items = [
    rawItem(5, { terminal: "t1", kind: "viewed" }), rawItem(4, { terminal: "t2" }),
    rawItem(3, { terminal: "t1" }), rawItem(2, { terminal: null }),
  ].map(validateImageItem);
  assert.deepEqual(imagesFor(items, "t1").map((item) => item.id), [hex(5), hex(3)]);
  assert.deepEqual(imagesFor(items, ""), []);
  assert.deepEqual(imagesFor(items, undefined), []);
  const split = splitByKind(items);
  assert.equal(split.viewed.length, 1);
  assert.equal(split.pasted.length, 3);
  const groups = groupByTerminal(items);
  assert.deepEqual(groups.map((group) => [group.terminal, group.items.length]), [["t1", 2], ["t2", 1], [null, 1]]);
  assert.equal(isRemoteTerminal("laptop/t3"), true);
  assert.equal(isRemoteTerminal("t3"), false);
});

test("labels: time today or with the date, size with a times sign", () => {
  const now = new Date(2031, 0, 15, 14, 32);
  assert.equal(timeLabel(new Date(2031, 0, 15, 9, 5).getTime(), now), "09:05");
  assert.equal(timeLabel(new Date(2031, 0, 3, 23, 59).getTime(), now), "3 Jan 23:59");
  assert.equal(timeLabel(new Date(2030, 11, 15, 8, 0).getTime(), now), "15 Dec 08:00");
  assert.equal(timeLabel(NaN, now), "—");
  assert.equal(sizeLabel(2560, 1440), "2560×1440");
  assert.equal(sizeLabel(0, 10), "—");
});

test("compare selection holds two ids and a third replaces the older one", () => {
  let selected = [];
  selected = toggleCompare(selected, "a");
  selected = toggleCompare(selected, "b");
  assert.deepEqual(selected, ["a", "b"]);
  selected = toggleCompare(selected, "c");
  assert.deepEqual(selected, ["b", "c"]);
  selected = toggleCompare(selected, "b");
  assert.deepEqual(selected, ["c"]);
  const items = [{ id: "c" }, { id: "x" }];
  assert.deepEqual(compareItems(items, ["gone", "/c"]), [{ id: "c" }]);
});

test("section limits share the page between two long lists", () => {
  assert.deepEqual(sectionLimits(100, 100, 60), { pasted: 30, viewed: 30 });
  assert.deepEqual(sectionLimits(100, 5, 60), { pasted: 55, viewed: 5 });
  assert.deepEqual(sectionLimits(10, 100, 60), { pasted: 10, viewed: 50 });
  assert.deepEqual(sectionLimits(0, 0, 60), { pasted: 0, viewed: 0 });
  for (const [p, v, limit] of [[61, 61, 60], [7, 90, 60], [200, 200, 120]]) {
    const caps = sectionLimits(p, v, limit);
    assert.ok(caps.pasted + caps.viewed <= limit);
  }
});

test("fit and side-by-side sizes stay inside the area and keep one height", () => {
  assert.deepEqual(fitBox(2000, 1000, 1000, 1000), { w: 1000, h: 500, scale: 0.5 });
  assert.equal(fitBox(100, 50, 1000, 1000).w, 100, "never above the picture's own size");
  assert.deepEqual(fitBox(0, 5, 10, 10), { w: 0, h: 0, scale: 0 });
  const pair = sideBySide({ w: 1600, h: 900 }, { w: 900, h: 1400 }, 1200, 700, { gap: 16, captionH: 44 });
  assert.ok(pair.h <= 700 - 44);
  assert.ok(pair.wA + pair.wB + 16 <= 1200);
  assert.ok(Math.abs(pair.wA / pair.h - 1600 / 900) < 0.02);
  assert.ok(Math.abs(pair.wB / pair.h - 900 / 1400) < 0.02);
  const wide = sideBySide({ w: 100, h: 100 }, { w: 100, h: 100 }, 400, 2000);
  assert.ok(wide.wA + wide.wB + 16 <= 400, "width limits the pair when the area is tall");
  assert.deepEqual(sideBySide(null, null, 10, 10), { h: 0, wA: 0, wB: 0 });
});

test("view is used while it is sharp enough, full otherwise", () => {
  const item = { w: 4000, h: 3000, view: "v.png", full: "f.png" };
  assert.equal(pickFile(item, 800, 600, 1), "view");
  assert.equal(pickFile(item, 1700, 900, 1), "full");
  assert.equal(pickFile(item, 900, 600, 2), "full");
  assert.equal(pickFile({ w: 800, h: 600, view: "f.png", full: "f.png" }, 100, 100), "full");
});

test("stepImage moves along the list without wrapping", () => {
  const list = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.equal(stepImage(list, "/b", 1), "/c");
  assert.equal(stepImage(list, "/c", 1), "/c");
  assert.equal(stepImage(list, "/a", -1), "/a");
  assert.equal(stepImage(list, "gone", 1), "gone");
});

test("terminal labels name the program and place, or say the terminal is closed", () => {
  const agentsList = [{ address: "t1", space_name: "api", tab_name: "Trace", program: { name: "Claude Code" } }];
  const terminalsList = [{ address: "t2", name: "shell", program: { name: "Bash" } }];
  assert.equal(terminalLabel("t1", { agentsList, terminalsList }), "Claude Code · api / Trace");
  assert.equal(terminalLabel("t2", { agentsList, terminalsList }), "Bash · shell");
  assert.equal(terminalLabel("t9", { agentsList, terminalsList }), "closed terminal");
  assert.equal(terminalLabel(null, {}), "Unknown terminal");
});

function reset() {
  state.clear();
  control.exec = null;
  control.watchers.length = 0;
  control.execCalls.length = 0;
  control.checking = false;
  setDemo(false);
}

function makeCx() {
  const tasks = [];
  const cx = {
    tasks,
    notify() {},
    spawn(task) {
      const promise = Promise.resolve().then(() => task(cx));
      tasks.push(promise);
      return promise;
    },
    timer: { every() {} },
  };
  return cx;
}

test("the source runs the scanner once, watches both folders and publishes only changes", async () => {
  reset();
  const outputs = [scanOutput([rawItem(1)]), scanOutput([rawItem(2), rawItem(1)])];
  control.exec = async () => ({ code: 0, stdout: JSON.stringify(outputs.shift() ?? scanOutput([rawItem(2), rawItem(1)])) });
  const cx = makeCx();
  const source = startImages(null, cx);
  assert.ok(source);
  await tick();
  await tick();

  const [cmd, argv, opts] = control.execCalls[0];
  assert.equal(cmd, "python3");
  assert.deepEqual(argv.slice(0, 2), ["-I", "/app-home/mods/herdr-control/images/scan.py"]);
  assert.deepEqual(argv.slice(2), ["--store", "/app-home/data/herdr-control/images"]);
  assert.ok(opts.timeout > 0);
  assert.deepEqual(imagesSnapshot().items.map((item) => item.id), [hex(1)]);
  assert.deepEqual(control.watchers.map((w) => w.dir).sort(), ["/cache/image-events", "/state/files"]);

  // A change in a watched folder runs the scanner once more.
  control.watchers.find((w) => w.dir === "/state/files").resolve(["/state/files/new.png"]);
  await tick();
  await tick();
  assert.equal(control.execCalls.length, 2);
  assert.deepEqual(imagesSnapshot().items.map((item) => item.id), [hex(2), hex(1)]);

  // An identical result does not write shared state again.
  let writes = 0;
  const before = state.get(IMAGES_KEY);
  state.set = new Proxy(state.set, { apply: (target, self, args) => { if (args[0] === IMAGES_KEY) writes += 1; return Reflect.apply(target, self, args); } });
  control.watchers.at(-1).resolve(["/cache/image-events/x.json"]);
  await tick();
  await tick();
  assert.equal(control.execCalls.length, 3);
  assert.equal(writes, 0);
  assert.equal(state.get(IMAGES_KEY), before);
  delete state.set;
  reset();
});

test("a change during a run triggers exactly one more run", async () => {
  reset();
  let release;
  let calls = 0;
  control.exec = () => {
    calls += 1;
    const out = { code: 0, stdout: JSON.stringify(scanOutput([rawItem(calls)])) };
    return calls === 1 ? new Promise((resolve) => { release = () => resolve(out); }) : Promise.resolve(out);
  };
  const cx = makeCx();
  const source = startImages(null, cx);
  await tick();
  source.trigger(cx);
  source.trigger(cx);
  source.trigger(cx);
  assert.equal(calls, 1, "one run at a time");
  release();
  await tick();
  await tick();
  await tick();
  assert.equal(calls, 2, "the burst of changes costs one extra run");
  reset();
});

test("failures keep the last good list and report a short error; retry runs again", async () => {
  reset();
  let mode = "ok";
  control.exec = async (cmd) => {
    if (mode === "ok") return { code: 0, stdout: JSON.stringify(scanOutput([rawItem(1)], { paste_dir: null })) };
    if (mode === "junk") return { code: 0, stdout: "not json" };
    throw new Error("no " + cmd);
  };
  const cx = makeCx();
  const source = startImages(null, cx);
  await tick();
  await tick();
  assert.equal(imagesSnapshot().items.length, 1);
  assert.equal(imagesSnapshot().error, null);
  assert.deepEqual(control.watchers.map((w) => w.dir), ["/cache/image-events"], "no paste folder yet: only the event folder is watched");

  const runs = control.execCalls.length;
  source.retry(cx);
  await tick();
  await tick();
  assert.ok(control.execCalls.length > runs, "a missing paste folder is retried on the timer");

  mode = "junk";
  source.trigger(cx);
  await tick();
  await tick();
  assert.equal(imagesSnapshot().items.length, 1, "the last good list stays");
  assert.match(imagesSnapshot().error, /unusable/);

  mode = "throw";
  source.trigger(cx);
  for (let i = 0; i < 6; i += 1) await tick();
  assert.equal(imagesSnapshot().items.length, 1);
  assert.equal(imagesSnapshot().error, "Python unavailable");
  reset();
});

test("a rejected watch is re-armed by retry, not in a loop", async () => {
  reset();
  control.exec = async () => ({ code: 0, stdout: JSON.stringify(scanOutput([rawItem(1)])) });
  const cx = makeCx();
  const source = startImages(null, cx);
  await tick();
  await tick();
  assert.equal(control.watchers.length, 2);
  control.watchers[1].reject(new Error("too many folders"));
  await tick();
  await tick();
  assert.equal(control.watchers.length, 2, "no tight loop after a rejection");
  const runs = control.execCalls.length;
  source.retry(cx);
  await tick();
  await tick();
  assert.equal(control.execCalls.length, runs + 1);
  assert.equal(control.watchers.length, 3, "the folder is watched again");
  reset();
});

test("nothing runs in demo mode, while checking, or for a copy that does not own the scan", async () => {
  reset();
  control.exec = async () => { throw new Error("must not run"); };
  setDemo(true);
  assert.equal(startImages(null, makeCx()), null);
  setDemo(false);
  control.checking = true;
  assert.equal(startImages(null, makeCx()), null);
  control.checking = false;
  assert.equal(startImages("content", makeCx()), null);
  assert.equal(startImages("aside", makeCx()), null);
  assert.deepEqual(control.execCalls, []);
  reset();
});

test("demo fixtures: two pasted, three viewed, both shapes, drawn from shipped SVGs", () => {
  setDemo(true);
  try {
    const snapshot = imagesSnapshot();
    assert.ok(snapshot.items.length >= 5);
    const { pasted, viewed } = splitByKind(snapshot.items);
    assert.equal(pasted.length, 2);
    assert.equal(viewed.length, 3);
    assert.ok(snapshot.items.some((item) => item.w > item.h));
    assert.ok(snapshot.items.some((item) => item.h > item.w));
    for (const item of snapshot.items) assert.match(imagePath(item, "thumb"), /^mods\/herdr-control\/demo-images\/[a-z-]+\.svg$/);
    assert.deepEqual(snapshot, getDemoData().images);
  } finally {
    setDemo(false);
  }
  assert.equal(isDemo(), false);
});

const demoProps = (over = {}) => {
  const snapshot = getDemoData().images;
  return {
    ui, palette, snapshot, now: new Date(), streaming: false,
    focusTerminal: snapshot.items[0].terminal, scope: "terminal", onScope() {}, onShowMore() {},
    compare: [], onToggleCompare() {}, onClearCompare() {}, onOpen() {}, onSideBySide() {},
    agentsList: getDemoData().agentsList, terminalsList: getDemoData().terminalsList, ...over,
  };
};

test("the screen shows one hero, both sections, and falls back to all terminals with a line", () => {
  setDemo(true);
  try {
    const own = renderImages(demoProps());
    const text = renderedText(own);
    assert.match(text, /Pasted/);
    assert.match(text, /Viewed by the agent/);
    assert.equal(collect(own, (el) => el.elementId === "images-hero").length, 1);
    assert.doesNotMatch(text, /Showing images from all terminals/);
    assert.equal(collect(own, (el) => String(el.elementId).startsWith("image-card-")).length, 4);

    const fallback = renderImages(demoProps({ focusTerminal: "t-none" }));
    assert.match(renderedText(fallback), /This terminal has no images yet\. Showing images from all terminals\./);
    assert.equal(collect(fallback, (el) => String(el.elementId).startsWith("image-card-")).length, 5);
    assert.match(renderedText(fallback), /Claude Code/);

    const remote = renderImages(demoProps({ focusTerminal: "laptop/t3" }));
    assert.match(renderedText(remote), /only images on this computer/i);
  } finally {
    setDemo(false);
  }
});

test("the screen explains what to do when there are no images", () => {
  const text = renderedText(renderImages(demoProps({ snapshot: { items: [], error: null } })));
  assert.match(text, /Images pasted into Claude Code appear here/);
  assert.match(text, /herdr-images/);
  assert.match(text, /No images yet/);
});

test("the screen shows at most one page of cards and offers Show more", () => {
  const items = Array.from({ length: 90 }, (_, i) => validateImageItem(rawItem(i + 1, { terminal: "t1", kind: i % 2 ? "viewed" : "pasted" })));
  const element = renderImages(demoProps({ snapshot: { items, error: null }, focusTerminal: "t1" }));
  assert.equal(collect(element, (el) => String(el.elementId).startsWith("image-card-")).length, 60);
  assert.match(renderedText(element), /Show more \(30 hidden\)/);
  const more = renderImages(demoProps({ snapshot: { items, error: null }, focusTerminal: "t1", limit: 120 }));
  assert.equal(collect(more, (el) => String(el.elementId).startsWith("image-card-")).length, 90);
});

test("compare bar needs two pictures before Side by side works", () => {
  const items = getDemoData().images.items;
  let opened = 0;
  const one = renderImages(demoProps({ compare: [images.imageKey(items[0])], onSideBySide: () => { opened += 1; } }));
  const goOne = collect(one, (el) => el.elementId === "images-compare-go")[0];
  assert.equal(goOne.actions.on_click, undefined);
  const two = renderImages(demoProps({ compare: [images.imageKey(items[0]), images.imageKey(items[1])], onSideBySide: () => { opened += 1; } }));
  const goTwo = collect(two, (el) => el.elementId === "images-compare-go")[0];
  goTwo.actions.on_click({}, {});
  assert.equal(opened, 1);
  assert.match(renderedText(two), /Clear/);
});

test("streaming mode hides pictures, names and paths on the screen and in the viewer", () => {
  state.set(STREAM_KEY, true);
  try {
    const items = getDemoData().images.items;
    const screen = renderImages(demoProps({ streaming: true }));
    const text = renderedText(screen);
    assert.match(text, /Images are hidden in streaming mode/);
    for (const item of items) assert.doesNotMatch(text, new RegExp(item.name.replace(".", "\\.")));
    assert.equal(collect(screen, (el) => typeof el.imagePath === "string").length, 0);

    const viewer = renderImageViewer({
      ui, palette, snapshot: { items }, streaming: true, id: images.imageKey(items[1]), compare: null, mode: "fit", zoom: 1,
      area: { w: 900, h: 600 }, focus: {}, onArea() {}, onMode() {}, onStep() {}, onSwap() {}, onSingle() {},
      onClose() {}, onKey() {},
    });
    const viewerText = renderedText(viewer);
    assert.match(viewerText, /Images are hidden in streaming mode/);
    assert.doesNotMatch(viewerText, new RegExp(items[1].name.replace(".", "\\.")));
    assert.doesNotMatch(viewerText, /\/demo\/screens/);
    assert.equal(collect(viewer, (el) => typeof el.imagePath === "string").length, 0);
  } finally {
    state.clear();
  }
});

function viewerProps(over = {}) {
  const items = getDemoData().images.items;
  return {
    ui, palette, snapshot: { items }, streaming: false, id: images.imageKey(items[1]), compare: null, mode: "fit", zoom: 1,
    area: { w: 1000, h: 700 }, focus: {}, onArea() {}, onMode() {}, onStep() {}, onSwap() {}, onSingle() {},
    onClose() {}, onKey() {}, ...over,
  };
}

test("viewer single mode fits the picture, 100% uses the full file at real size", () => {
  const items = getDemoData().images.items;
  const item = items[1]; // 1600x900
  const fit = renderImageViewer(viewerProps());
  const fitted = collect(fit, (el) => typeof el.imagePath === "string")[0];
  assert.equal(fitted.imagePath, `${DEMO_IMAGE_DIR}/${item.thumb}`);
  assert.ok(fitted.layout.w <= 1000 - 20);
  assert.ok(Math.abs(fitted.layout.w / fitted.layout.h - 1600 / 900) < 0.02);

  const actual = renderImageViewer(viewerProps({ mode: "actual", zoom: 2 }));
  const real = collect(actual, (el) => typeof el.imagePath === "string")[0];
  assert.equal(real.layout.w, 800);
  assert.equal(real.layout.h, 450);
  assert.match(renderedText(actual), /\/demo\/screens\/dashboard\.svg/);
  assert.match(renderedText(actual), /2 of 4/);
});

test("viewer side by side draws two pictures at one height", () => {
  const items = getDemoData().images.items;
  const element = renderImageViewer(viewerProps({ compare: [images.imageKey(items[1]), images.imageKey(items[3])], id: null }));
  const pics = collect(element, (el) => typeof el.imagePath === "string");
  assert.equal(pics.length, 2);
  assert.equal(pics[0].layout.h, pics[1].layout.h);
  assert.ok(pics[0].layout.w + pics[1].layout.w + 16 <= 1000);
  const text = renderedText(element);
  assert.match(text, /Swap/);
  assert.match(text, /dashboard\.svg/);
  assert.match(text, /login-form\.svg/);
});

test("viewer previous and next follow the same terminal's list and stop at the ends", () => {
  const items = getDemoData().images.items;
  const sameTerminal = items.filter((item) => item.terminal === items[0].terminal);
  const steps = [];
  const first = renderImageViewer(viewerProps({ id: images.imageKey(sameTerminal[0]), onStep: (delta) => steps.push(delta) }));
  const prev = collect(first, (el) => el.elementId === "viewer-prev")[0];
  const next = collect(first, (el) => el.elementId === "viewer-next")[0];
  assert.equal(prev.actions.on_click, undefined, "no previous at the start");
  next.actions.on_click({}, {});
  assert.deepEqual(steps, [1]);
  const last = renderImageViewer(viewerProps({ id: images.imageKey(sameTerminal.at(-1)) }));
  assert.equal(collect(last, (el) => el.elementId === "viewer-next")[0].actions.on_click, undefined);
});

test("viewer says so when the picture is gone", () => {
  const element = renderImageViewer(viewerProps({ id: "ffffffffffffffff" }));
  assert.match(renderedText(element), /no longer available/);
});

test("generated paste names read Pasted image; other names stay", () => {
  assert.equal(images.displayName({ name: "herdr-paste-1796956409790123456.png" }), "Pasted image");
  assert.equal(images.displayName({ name: "herdr-paste-12.webp" }), "Pasted image");
  assert.equal(images.displayName({ name: "herdr-paste-abc.png" }), "herdr-paste-abc.png");
  assert.equal(images.displayName({ name: "claude-paste-1800000000000-0a1b2c3d.png" }), "Pasted image");
  assert.equal(images.displayName({ name: "claude-paste-18-0a1b2c3d.webp" }), "Pasted image");
  assert.equal(images.displayName({ name: "claude-paste-18-xyz.png" }), "claude-paste-18-xyz.png");
  assert.equal(images.displayName({ name: "shot.png" }), "shot.png");
});

test("grid columns share the measured width, cards at least 188 wide", () => {
  assert.deepEqual(images.gridColumns(0), { cols: 0, card: 188 });
  for (const width of [150, 188, 400, 600, 984, 1500]) {
    const { cols, card } = images.gridColumns(width);
    assert.ok(cols >= 1);
    assert.ok(card >= Math.min(188, width));
    assert.ok(cols * card + (cols - 1) * 10 <= width);
    assert.ok(width - (cols * card + (cols - 1) * 10) < cols, "no empty strip beyond rounding");
  }
});

test("the remote note shows only when the terminal has no images; the scan error says the list may be old", () => {
  setDemo(true);
  try {
    const items = getDemoData().images.items.map((item) => ({ ...item, terminal: "laptop/t3" }));
    const withImages = renderedText(renderImages(demoProps({ snapshot: { items, error: null }, focusTerminal: "laptop/t3" })));
    assert.doesNotMatch(withImages, /another machine/);
    const empty = renderedText(renderImages(demoProps({ snapshot: { items: [], error: null }, focusTerminal: "laptop/t3" })));
    assert.match(empty, /another machine/);
    const old = renderedText(renderImages(demoProps({ snapshot: { items, error: "scan failed: boom" }, focusTerminal: "laptop/t3" })));
    assert.match(old, /Image list may be out of date/);
  } finally {
    setDemo(false);
  }
});

test("streaming mode leaves out Open and Compare; the compare state sits in the chips row", () => {
  setDemo(true);
  try {
    const screen = renderImages(demoProps({ streaming: true }));
    assert.equal(collect(screen, (el) => el.elementId === "images-hero-open").length, 0);
    assert.equal(collect(screen, (el) => String(el.elementId).startsWith("image-compare-")).length, 0);
    assert.equal(collect(screen, (el) => String(el.elementId).startsWith("image-open-")).length, 0);
    const items = getDemoData().images.items;
    const idle = renderImages(demoProps());
    const picked = renderImages(demoProps({ compare: [images.imageKey(items[0])] }));
    const rowOf = (tree) => collect(tree, (el) => el.elementId === "images-scope-all")[0];
    assert.ok(rowOf(idle) && rowOf(picked));
    assert.equal(collect(picked, (el) => el.elementId === "images-compare-bar").length, 0, "no bar that pushes the cards");
    assert.match(renderedText(picked), /pick one more/);
    const card = renderImages(demoProps({ gridWidth: 600 }));
    const first = collect(card, (el) => String(el.elementId).startsWith("image-card-"))[0];
    assert.equal(first.layout.w, 193, "three columns share 600 px");
  } finally {
    setDemo(false);
  }
});

test("100% mode gives the scrolled box its full size on both axes and keys the scroll to the image", () => {
  const item = getDemoData().images.items[3]; // 900x1400
  for (const zoom of [1, 2]) {
    const tree = renderImageViewer(viewerProps({ mode: "actual", zoom, id: images.imageKey(item), area: { w: 500, h: 400 } }));
    const inner = collect(tree, (el) => el.elementId === "viewer-scroll-inner")[0];
    assert.equal(inner.layout.w, Math.max(480, Math.round(900 / zoom)));
    assert.equal(inner.layout.h, Math.max(380, Math.round(1400 / zoom)));
    assert.ok(collect(tree, (el) => el.elementId === `viewer-scroll-${images.imageKey(item)}`).length === 1);
  }
  const small = collect(renderImageViewer(viewerProps({ mode: "actual", area: { w: 2000, h: 1500 } })), (el) => el.elementId === "viewer-scroll-inner")[0];
  assert.equal(small.layout.w, 1980);
  assert.equal(small.layout.h, 1480);
});

test("more=true runs again at once while new pictures arrive, then stops", async () => {
  reset();
  const outputs = [
    scanOutput([rawItem(1)], { more: true }),
    scanOutput([rawItem(2), rawItem(1)], { more: true }),
    scanOutput([rawItem(2), rawItem(1)], { more: true }),
    scanOutput([rawItem(3)], { more: true }),
  ];
  const seen = [];
  control.exec = async () => {
    const out = outputs.shift();
    seen.push(out.items.length);
    return { code: 0, stdout: JSON.stringify(out) };
  };
  const cx = makeCx();
  startImages(null, cx);
  for (let i = 0; i < 12; i += 1) await tick();
  assert.equal(control.execCalls.length, 3, "a run with more=true and nothing new ends the chain");
  assert.deepEqual(imagesSnapshot().items.map((item) => item.id), [hex(2), hex(1)]);
  reset();
});

test("a throwing spawn does not leave the source stuck", async () => {
  reset();
  control.exec = async () => ({ code: 0, stdout: JSON.stringify(scanOutput([rawItem(1)])) });
  let fail = true;
  const cx = makeCx();
  const realSpawn = cx.spawn;
  cx.spawn = (task) => { if (fail) throw new Error("no spawn"); return realSpawn(task); };
  const source = startImages(null, cx);
  fail = false;
  source.trigger(cx);
  for (let i = 0; i < 4; i += 1) await tick();
  assert.equal(control.execCalls.length, 1);
  reset();
});

const hintArgs = (over = {}) => ({
  terminal: "t1",
  items: [rawItem(1, { terminal: "t1", name: "herdr-paste-1.png", path: "/state/files/t1/herdr-paste-1.png" })],
  agentsList: [{ address: "t1", program: { key: "claude", name: "Claude Code" } }],
  terminalsList: [],
  streaming: false,
  ...over,
});

test("plugin hint: shown for a Claude terminal with only Herdr pastes", () => {
  assert.equal(pluginHint(hintArgs()), PLUGIN_HINT);
  assert.equal(pluginHint(hintArgs({ items: [] })), PLUGIN_HINT);
  assert.equal(pluginHint(hintArgs({ agentsList: [], terminalsList: [{ address: "t1", program: { name: "CLAUDE" } }] })), PLUGIN_HINT);
  assert.match(PLUGIN_HINT, /\/reload-plugins/);
});

test("plugin hint: hidden after a picture the plugin reported", () => {
  const viewed = rawItem(2, { terminal: "t1", kind: "viewed", path: "/x/a.png" });
  assert.equal(pluginHint(hintArgs({ items: [viewed] })), null);
  for (const path of ["/cache/herdr-control/image-events/claude-paste-1-abcd1234.png", "C:\\Cache\\herdr-control\\image-events\\claude-paste-1-abcd1234.png"]) {
    assert.equal(pluginHint(hintArgs({ items: [rawItem(3, { terminal: "t1", kind: "pasted", path })] })), null);
  }
  // A picture of another terminal does not count.
  assert.equal(pluginHint(hintArgs({ items: [rawItem(4, { terminal: "t2", kind: "viewed" })] })), PLUGIN_HINT);
});

test("plugin hint: hidden for other programs, remote terminals, streaming and no focus", () => {
  assert.equal(pluginHint(hintArgs({ agentsList: [{ address: "t1", program: { key: "codex", name: "Codex" } }] })), null);
  assert.equal(pluginHint(hintArgs({ agentsList: [], terminalsList: [] })), null);
  assert.equal(pluginHint(hintArgs({ terminal: "laptop/t1", agentsList: [{ address: "laptop/t1", program: { key: "claude" } }] })), null);
  assert.equal(pluginHint(hintArgs({ streaming: true })), null);
  assert.equal(pluginHint(hintArgs({ terminal: null })), null);
  assert.equal(pluginHint(), null);
});

test("the screen and the rail show the plugin hint only while it applies", () => {
  const demo = getDemoData();
  const claude = "t-claude";
  const lists = { agentsList: [{ address: claude, program: { key: "claude", name: "Claude Code" } }], terminalsList: [] };
  const only = (item) => ({ items: [item], error: null });
  const herdrPaste = rawItem(5, { terminal: claude, name: "herdr-paste-5.png" });
  const reported = rawItem(6, { terminal: claude, kind: "viewed" });
  const screen = (snapshot, over = {}) => renderImages(demoProps({ snapshot, focusTerminal: claude, ...lists, ...over }));
  const rail = (snapshot, over = {}) => renderAside({
    ui, palette, jump() {}, maskHost: (x) => x, maskPath: (x) => x, streaming: false, collectEntries: [], localEntry: null,
    spacesList: demo.spacesList, agentsList: lists.agentsList, terminalsList: lists.terminalsList,
    focusedInfo: { terminal: claude }, images: snapshot, ...over,
  });
  const has = (element, id) => collect(element, (el) => el.elementId === id).length;

  assert.equal(has(screen(only(herdrPaste)), "images-plugin-hint"), 1);
  assert.match(renderedText(screen(only(herdrPaste))), /then \/reload-plugins\./);
  assert.equal(has(screen(only(reported)), "images-plugin-hint"), 0);
  assert.equal(has(screen(only(herdrPaste), { streaming: true }), "images-plugin-hint"), 0);

  assert.equal(has(rail(only(herdrPaste)), "aside-images-hint"), 1);
  assert.equal(has(rail(only(reported)), "aside-images-hint"), 0);
  assert.equal(has(rail(only(herdrPaste), { streaming: true }), "aside-images-hint"), 0);
  assert.equal(has(rail({ items: [], error: null }), "aside-images-hint"), 1);
  assert.equal(has(rail(only(herdrPaste), { focusedInfo: { terminal: null } }), "aside-images-hint"), 0);
});

test("validateScan keeps only the known plugin states", () => {
  assert.equal(validateScan(scanOutput([], { plugin: "missing" })).plugin, "missing");
  assert.equal(validateScan(scanOutput([], { plugin: "installed" })).plugin, "installed");
  for (const plugin of [undefined, null, true, "other"]) assert.equal(validateScan(scanOutput([], { plugin })).plugin, null);
});

test("plugin hint: names a missing plugin, and does not ask to install an installed one", () => {
  assert.equal(pluginHint(hintArgs({ plugin: "missing" })), PLUGIN_MISSING_HINT);
  assert.equal(pluginHint(hintArgs({ plugin: "installed" })), PLUGIN_INSTALLED_HINT);
  assert.doesNotMatch(PLUGIN_INSTALLED_HINT, /[Ii]nstall /);
  // A session started with its own copy of the plugin reports pictures although the list says "missing".
  const viewed = rawItem(2, { terminal: "t1", kind: "viewed", path: "/x/a.png" });
  assert.equal(pluginHint(hintArgs({ plugin: "missing", items: [viewed] })), null);
  assert.equal(pluginEmptyState(null), null);
});

test("with nothing recorded yet the rail and the screen give the missing plugin as the reason", () => {
  const demo = getDemoData();
  const claude = "t-claude";
  const agentsList = [{ address: claude, program: { key: "claude", name: "Claude Code" } }];
  const rail = (plugin, terminal = claude) => renderedText(renderAside({
    ui, palette, jump() {}, maskHost: (x) => x, maskPath: (x) => x, streaming: false, collectEntries: [], localEntry: null,
    spacesList: demo.spacesList, agentsList, terminalsList: [], focusedInfo: { terminal }, images: { items: [], error: null, plugin },
  }));
  assert.match(rail("missing"), /Images plugin not installed/);
  assert.match(rail("missing"), /Install it \(see README\), then run \/reload-plugins/);
  assert.doesNotMatch(rail("installed"), /Install it|not installed/);
  assert.match(rail("installed"), /\/reload-plugins/);
  assert.match(rail(null), /if it is missing/);
  assert.doesNotMatch(rail("missing", "t-shell"), /plugin/i);

  const screen = renderImages(demoProps({
    snapshot: { items: [], error: null, plugin: "missing" }, focusTerminal: claude, agentsList, terminalsList: [],
  }));
  assert.match(renderedText(collect(screen, (el) => el.elementId === "images-plugin-hint")[0]), /only with the herdr-images plugin/);
});
