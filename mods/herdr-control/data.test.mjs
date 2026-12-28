// Regression tests for collector validation, view models and streaming mode.
// Run with: node --test mods/herdr-control/data.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

let localCatalogAvailable = false;

// Stub the Herdr runtime when running under Node.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "herdr") {
      return { url: "herdr://stub", shortCircuit: true };
    }
    if (specifier === "gpui-kit" || specifier === "gpui-base") {
      return { url: "gpui://stub", shortCircuit: true };
    }
    if (specifier === "./catalog.local.js") {
      if (!localCatalogAvailable) throw new Error("The optional catalog is absent");
      return { url: "data:text/javascript,export const CATALOG = [];", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "gpui://stub") {
      return {
        format: "module",
        source: `
          export class View {}
          function element() {
            const result = { content: [], actions: {}, labels: [], layout: {} };
            const proxy = new Proxy(result, {
              get(target, name) {
                if (name in target) return target[name];
                if (name === "then" || typeof name !== "string") return undefined;
                return (...args) => {
                  if (name === "child") target.content.push(args[0]);
                  if (name === "children") target.content.push(...args[0]);
                  if (name === "when" && args[0]) args[1](proxy);
                  if (name === "id") target.elementId = args[0];
                  if (name === "h") target.layout.height = args[0];
                  if (name === "overflow_y_scrollbar") target.layout.scrollY = true;
                  if ((name === "tooltip" || name === "accessibility_label") && typeof args[0] === "string") {
                    target.labels.push(args[0]);
                  }
                  if (name.startsWith("on_")) target.actions[name] = args.at(-1);
                  return proxy;
                };
              },
            });
            return proxy;
          }
          export const div = element, h_flex = element, v_flex = element, svg = element, image = element;
          export const Switch = { new: element };
          export const Popover = { new: (id) => {
            const el = element().id(id);
            const popover = new Proxy({}, { get: (_target, name) => (...args) => {
              if (name === "trigger" || name === "content") el.child(args[0]);
              if (name === "open") el.isOpen = args[0];
              if (name.startsWith("on_")) el.actions[name] = args.at(-1);
              return name === "content" ? el : popover;
            } });
            return popover;
          } };
          export const Scrollbar = { new: () => element(), vertical: () => element() };
          export const ScrollHandle = { new: () => ({ scroll_to_item() {} }) };
          export const TextView = { markdown: (_id, text) => element().child(text) };
        `,
        shortCircuit: true,
      };
    }
    if (url === "herdr://stub") {
      return {
        format: "module",
        source: `
          export const state = new Map();
          export const targets = [];
          export const hostReads = [];
          export const calls = [];
          export const transport = { exec: null };
          const read = (name, value) => { hostReads.push(name); return value; };
          export const fonts = () => read("fonts", ["PRIVATE_FONT"]);
          export const settings = () => read("settings", { ui_font: "PRIVATE_FONT" });
          export const machines = () => read("machines", targets);
          export const spaces = () => read("spaces", [{ name: "PRIVATE_SPACE" }]);
          export const agents = () => read("agents", [{ title: "PRIVATE_AGENT" }]);
          export const panes = () => read("panes", [{ title: "PRIVATE_PANE" }]);
          export const terminals = () => read("terminals", [{ name: "PRIVATE_TERMINAL" }]);
          export const focused = () => read("focused", state.get("test.focused") ?? { terminal: "PRIVATE_ADDRESS" });
          export const keys = () => read("keys", []);
          export const commands = () => read("commands", []);
          export const props = () => ({});
          export const theme = () => ({});
          export const window = () => ({ platform: "windows" });
          export const shared = (key) => state.get(key);
          export const setShared = (key, value) => state.set(key, value);
          export const checking = () => false;
          export const appHome = () => "/app-home";
          export const watchFolder = () => new Promise(() => {});
          export const exec = (...args) => transport.exec(...args);
          export const hc = (...args) => calls.push(["hc", ...args]);
          export const setAgentOrder = (...args) => calls.push(["setAgentOrder", ...args]);
          export const openOverlay = (...args) => calls.push(["openOverlay", ...args]);
          export const closeOverlay = (...args) => calls.push(["closeOverlay", ...args]);
          export const readTextFile = (...args) => calls.push(["readTextFile", ...args]);
          export const layout = () => state.get("test.layout") ?? {};
          export const run = (...args) => calls.push(args);
          export const commandWaiters = [];
          export const nextCommand = () => new Promise((resolve) => commandWaiters.push(resolve));
        `,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  dedupeBackgroundLive,
  buildShellSummary,
  machineFromAddress,
  parseSsOutput,
  parseDockerPsOutput,
  parseDockerStatsOutput,
  parseDockerNetIo,
  isValidDockerContainerName,
  buildDockerLogsTabSpec,
  mergeDockerContainers,
  parseRemoteMachineEntry,
  formatAddrPort,
  summarizePorts,
  buildMachinesView,
  buildMachineModels,
  buildUsageRows,
  estimateOpenCodeGoSpend,
  estimateRowUsd,
  findPriceRule,
  localIsoDate,
  opencodeGoPeriodStart,
  countLabel,
  formatTokens,
  formatStaleAge,
  summarizeUsageTokens,
  INVALID_COLLECTOR_RESULT,
  sidebarLayout,
  sidebarListBudget,
  sidebarTerminalPreview,
  buildUsageCard,
  tightestProgram,
  describeUsage,
  fitUsageCard,
  usageCardRoom,
  sidebarListReserve,
  createRunGuard,
  keepNewerLimits,
  tailscaleRoutes,
  validateCollectorResult,
} = await import("./data.js");
const { COLLECT_KEY, askingLimits, collectedEntry, refreshLimits, startCollector } = await import("./collector.js");
const { COLLECTOR_BOOTSTRAP } = await import("./collector/packed.js");
const { CATALOG, loadCatalog } = await import("./catalog.js");
const {
  STREAM_KEY, formatDockerPortsDisplay, maskBranch, maskContainer, maskError, maskHost,
  maskIp, maskPath, maskText, maskTitle, maskUser,
} = await import("./mask.js");
const { state, targets, transport, hostReads, calls, commandWaiters } = await import("herdr");
const { getDemoData, DEMO_KEY, TOGGLE_DEMO_COMMAND } = await import("./demo.js");
const { isDemo, setDemo } = await import("./demo-mode.js");
const { readDashboard } = await import("./source.js");
const { default: HerdrControl } = await import("./main.js");
const { inControlLayout, jump } = await import("./nav.js");
const { default: Tabs } = await import("../herdr-control-tabs/main.js");
const { default: Phrases } = await import("../herdr-control-phrases/main.js");
const controlLayout = JSON.parse(readFileSync(new URL("../../layouts/herdr-control.json", import.meta.url), "utf8"));
let panelNode = null;
try { panelNode = JSON.parse(readFileSync(new URL("../../layouts/snippets/herdr-control-panel.json", import.meta.url), "utf8")); } catch (error) {
  if (error?.code !== "ENOENT") throw error;
}
const demoKey = (n) => `build-server/demo-terminal-1-1/d00000000000000${n}`;
const panelTest = panelNode ? test : test.skip;

test("demo fixtures survive collector validation and exercise the dashboard view models", () => {
  const now = new Date();
  const demo = getDemoData(now);
  for (const { machine, result } of demo.collectEntries) {
    if (machine === "staging") {
      assert.equal(result, null);
      continue;
    }
    assert.deepEqual(validateCollectorResult(result, { remote: machine !== null }), result);
  }
  const summary = buildShellSummary({ ...demo, now });
  assert.equal(summary.userLine, "demo@control-desk");
  assert.equal(summary.tailnetName, "example-tailnet.ts.net");
  assert.equal(summary.onlineMachines, 4);
  assert.equal(summary.totalMachines, 5);
  assert.equal(summary.publicPorts, 2);
  assert.equal(summary.blockedAgents, 2);
  assert.equal(summary.spacesCount, 3);
  assert.equal(summary.liveTerminals, 5);
  const rows = buildUsageRows(demo.collectEntries, now);
  assert.equal(rows.length, 4);
  assert.equal(rows.find((row) => row.id === "claude").five, 93);
  assert.deepEqual(rows.filter((row) => row.limitNotice).map((row) => row.id), ["opencode"]);
  const demoGo = rows.find((row) => row.id === "opencode").goSpend;
  assert.ok(demoGo.usd > 0);
  assert.match(demoGo.label, /^~?\$\d+\.\d{2} \/ \$80 this period \(est\.\)$/);
  const quota = demo.localEntry.result.limits;
  const nowSeconds = now.getTime() / 1000;
  for (const id of ["claude", "codex", "antigravity"]) {
    assert.ok(quota[id].five.resets_at > nowSeconds);
    assert.ok(quota[id].week.resets_at > nowSeconds);
  }
  assert.equal(quota.opencode.five.status, "ok");
  assert.equal(quota.opencode.week.status, "rate-limited");
  assert.equal(quota.opencode.week.remaining, 0);
  assert.equal(quota.opencode.month.window_minutes, 43200);
  assert.ok([quota.opencode.five, quota.opencode.week, quota.opencode.month]
    .every((window) => window.resets_at > nowSeconds));
  assert.equal(rows.find((row) => row.id === "opencode").limitNotice, "week limit reached · resets in 2d");
  const { models } = buildMachineModels({ ...demo, limitsMap: demo.limits, now });
  const build = models.find((machine) => machine.key === "build-server");
  assert.deepEqual(build.remote.containers.map(({ name }) => name).sort(), ["api", "postgres", "web", "worker"]);
  assert.equal(build.traffic.limitB, 4.5 * 10 ** 12);
  assert.equal(buildMachinesView(demo).reduce((count, machine) => count + machine.terminalCount, 0), 5);
  assert.equal(models.find((machine) => machine.key === "staging").online, false);
});

test("demo timestamps roll forward with the wall clock", () => {
  const first = new Date(2030, 11, 31, 23, 59);
  const second = new Date(2031, 0, 1, 0, 0);
  for (const [now, date] of [[first, "2030-12-31"], [second, "2031-01-01"]]) {
    const result = getDemoData(now).localEntry.result;
    assert.equal(result.usage.days[0].date, date);
    assert.equal(Date.parse(result.generated_at), now.getTime() - 60_000);
    assert.equal(result.limits.opencode.week.resets_at * 1000 - now.getTime(), 2 * 86_400_000);
  }
});

function renderedText(element) {
  if (typeof element === "string") return element;
  return [...(element?.labels ?? []), ...(element?.content ?? []).map(renderedText)].join("\n");
}

function renderedElement(element, id) {
  if (element?.elementId === id) return element;
  for (const child of element?.content ?? []) {
    const match = renderedElement(child, id);
    if (match) return match;
  }
  return null;
}

test("full-layout navigation requires the control stack even when the layout name matches", () => {
  const terminal = { terminal: "t1" };
  try {
    state.set("layout", "renamed-control");
    state.set("test.layout", controlLayout);
    assert.equal(inControlLayout(), true);
    jump("agent.focus", terminal);
    assert.deepEqual(calls.splice(0), [
      ["agent.focus", terminal],
      ["layout.select", { stack: "work-stack", child: "terminal" }],
    ]);

    state.set("layout", "herdr-control");
    state.set("test.layout", { type: "row", children: [{ id: "work-stack", type: "stack" }, { id: "panel", content: { mod: "herdr-control" } }] });
    assert.equal(inControlLayout(), false);
    jump("agent.focus", terminal);
    assert.deepEqual(calls, [["agent.focus", terminal]]);
  } finally {
    state.clear();
    calls.length = 0;
  }
});

panelTest("the installed panel renders its own dashboard without a terminal return control", () => {
  state.set("test.layout", { type: "row", children: [panelNode] });
  setDemo(true);
  const cx = { spawn() {}, notify() {}, timer: { every() {} } };
  try {
    const panel = new HerdrControl();
    panel.init(panelNode.content.props, cx);
    assert.equal(panel.currentScreen(), "overview");
    for (const width of [null, panelNode.min, panelNode.size.px]) {
      panel.width = width;
      const view = renderedText(panel.render(cx));
      assert.match(view, /Overview · Herdr Control/);
      assert.match(view, /DEMO DATA/);
      assert.doesNotMatch(view, /Back to terminal/);
    }
    renderedElement(panel.render(cx), "nav-agents").actions.on_click(null, cx);
    assert.equal(panel.currentScreen(), "agents");
    const table = renderedElement(panel.render(cx), "agents-sessions-scroll");
    assert.match(renderedText(table), /Duration/);
    assert.deepEqual(calls, []);
  } finally {
    state.clear();
    calls.length = 0;
  }
});

test("a dashboard tab hides the terminal return control when no terminal is focused", () => {
  const cx = { spawn() {}, notify() {}, timer: { every() {} } };
  try {
    state.set("test.focused", { terminal: null });
    const tab = new HerdrControl();
    tab.init({}, cx);
    assert.doesNotMatch(renderedText(tab.render(cx)), /Back to terminal/);
    state.set("test.focused", { terminal: "t1" });
    assert.match(renderedText(tab.render(cx)), /Back to terminal/);
  } finally {
    state.clear();
    hostReads.length = 0;
  }
});

test("the demo sidebar reserves space for its bottom cards before fitting terminal rows", () => {
  const cx = { spawn() {}, notify() {}, timer: { every() {} } };
  state.set("test.layout", controlLayout);
  setDemo(true);
  try {
    const nav = new HerdrControl();
    nav.init({ part: "nav" }, cx);

    // Header and the lower cards are measured; the Usage card takes the fullest form that leaves the list its reserve.
    for (const [height, form, listHeight, hidden, scroll] of [
      [1152, "rows", 328, 0, false],
      [924, "rows", 100, 3, false],
      [923, "lines", 222, 0, false],
      [801, "lines", 100, 3, false],
      [800, "one", 159, 2, false],
      [700, "one", 59, 5, false],
      [699, "one", 154, 2, false],
      [567, "one", 22, 5, false],
      [566, "one", 22, 5, true],
    ]) {
      const cardHeight = { rows: 217, lines: 94, one: 34 }[form];
      const restHeight = height >= 700 ? 178 : 82;
      const open = form === "rows";
      state.set("herdr-control.usageSheet", open);
      let view = nav.render(cx);
      view.actions.on_size_change({ width: 232, height }, cx);
      view = nav.render(cx);
      renderedElement(view, "nav-header").actions.on_size_change({ width: 212, height: 304 }, cx);
      renderedElement(view, "nav-footer-rest").actions.on_size_change({ width: 212, height: restHeight }, cx);
      renderedElement(view, "nav-footer").actions.on_size_change({ width: 212, height: cardHeight + 10 + restHeight }, cx);
      view = nav.render(cx);
      assert.equal(renderedElement(view, "sidebar-usage").layout.height, cardHeight);

      const preview = renderedElement(view, "nav-terminals-preview");
      assert.equal(preview.layout.height, listHeight);
      assert.equal(preview.actions.on_size_change, undefined);
      assert.equal(Boolean(renderedElement(view, "nav").layout.scrollY), scroll);
      assert.equal(renderedElement(view, "usage-popover").isOpen, open);
      const closed = ["claude", "codex", "antigravity", "opencode"].flatMap((id) => {
        const program = renderedElement(view, `sidebar-usage-${id}`);
        return program ? [renderedText(program).split("\n").filter(Boolean).join(" ")] : [];
      });
      assert.deepEqual(closed, {
        rows: [
          "Claude 5h 93% week 61% Fable 71%", "Codex 5h 74% week 13%",
          "Antigravity 5h 89% week 72% Cl/GPT 18%", "OpenCode 5h 55% week 0%",
        ],
        lines: ["Claude week 61%", "Codex week 13%", "Antigravity Cl/GPT 18%", "OpenCode week 0%"],
        one: ["OpenCode week 0%"],
      }[form]);
      const sheet = renderedText(renderedElement(view, "usage-sheet"));
      assert.match(sheet, /5 hours\nback in 2h 30m\n74% left/);
      assert.equal(sheet.match(/Last read (?:\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}:\d{2}/g)?.length, 4);
      assert.match(sheet, /Week, Fable\n/);
      assert.match(sheet, /Week, Claude and GPT\n+18% left\nback in .* · read 4\dm ago/);
      assert.match(sheet, /week limit reached · resets in 2d/);
      assert.match(sheet, /Week\nback in 2d \(.*\)\nused up/);
      assert.ok(renderedElement(view, "stream-switch-row"));
      assert.equal(Boolean(renderedElement(view, "tailnet-card")), height >= 700);
      const back = renderedElement(view, "return-terminal");
      assert.ok(back.actions.on_click);
      assert.ok(height >= 700 ? renderedText(back).includes("Back to terminal") : back.labels.includes("Back to terminal"));
      assert.equal(Boolean(renderedElement(view, "nav-tab-build-server/demo-api-tab-1")), hidden < 5);
      assert.equal(Boolean(renderedElement(view, "nav-tab-workstation/demo-web-app-tab-2")), hidden < 2);
      assert.equal(Boolean(renderedElement(view, "nav-space-demo-docs")), hidden === 0);
      assert.equal(Boolean(renderedElement(view, "nav-tab-demo-docs-tab-1")), hidden === 0);

      const more = renderedElement(view, "nav-terminals-more");
      if (hidden) {
        assert.ok(more);
        assert.ok(more.content.includes(`+ ${hidden} more`));
        more.actions.on_click(null, cx);
        assert.equal(nav.currentScreen(), "spaces");
      } else {
        assert.equal(more, null);
      }
    }
  } finally {
    state.clear();
    calls.length = 0;
  }
});

test("screenshot commands drive the layout, panel and tab in live and demo modes", async () => {
  const routes = [
    ["goto-overview", "overview"], ["goto-spaces", "spaces"],
    ["goto-machines", "machines"], ["goto-ports", "ports"],
    ["goto-approvals", "approvals"], ["goto-images", "images"], ["goto-agents-now", "agents", "now"],
    ["goto-agents-usage", "agents", "usage"], ["goto-agents-catalog", "agents", "catalog"],
  ];

  try {
    for (const part of (panelNode ? ["nav", "panel", null] : ["nav", null])) {
      for (const demo of [false, true]) {
        state.clear();
        calls.length = 0;
        commandWaiters.length = 0;
        if (part === "nav") {
          state.set("layout", "herdr-control");
          state.set("test.layout", controlLayout);
        } else if (part === "panel") {
          state.set("test.layout", { type: "row", children: [panelNode] });
        }
        setDemo(demo);
        const tasks = [];
        const cx = { spawn: (task) => tasks.push(task), notify() {}, timer: { every() {} } };
        const owner = new HerdrControl();
        owner.init({ part }, cx);
        if (part === "panel" && !demo) {
          assert.equal(tasks.length, 2, "the panel schedules collection and listens for commands");
        }
        tasks.at(-1)(cx);
        async function send(command) {
          commandWaiters.shift()(command);
          await Promise.resolve();
        }

        for (const [command, screen, tab] of routes) {
          calls.length = 0;
          if (part === "nav") state.set("herdr-control.view", "terminal");
          await send(command);
          assert.equal(owner.currentScreen(), screen, command);
          if (tab) assert.equal(owner.currentAgentsTab(), tab, command);
          if (part === "nav") {
            assert.equal(state.get("herdr-control.view"), "screen");
            assert.deepEqual(calls.at(-1), ["layout.select", { stack: "work-stack", child: "screen" }]);
          } else {
            assert.deepEqual(calls, []);
          }
        }

        await send("stream-on");
        assert.equal(state.get(STREAM_KEY), true);
        await send("stream-off");
        assert.equal(state.get(STREAM_KEY), false);
        await send("usage-collapse");
        assert.equal(state.get("herdr-control.usageSheet"), false);
        await send("usage-expand");
        assert.equal(state.get("herdr-control.usageSheet"), true);
        if (part === "nav" && demo) {
          owner.height = 800;
          assert.equal(renderedElement(owner.render(cx), "usage-popover").isOpen, true);
          await send("usage-collapse");
          assert.equal(renderedElement(owner.render(cx), "usage-popover").isOpen, false);
          renderedElement(owner.render(cx), "usage-popover").actions.on_open_change(true, cx);
          assert.equal(state.get("herdr-control.usageSheet"), true);
        }
        await send("goto-agents-unknown");
        assert.equal(owner.currentAgentsTab(), "catalog");
      }
    }
  } finally {
    state.clear();
    calls.length = 0;
    commandWaiters.length = 0;
  }
});

test("demo screens and optional mods never read live data or launch a process", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2031, 0, 1, 14, 32) });
  hostReads.length = 0;
  calls.length = 0;
  const tasks = [];
  const ticks = [];
  const processes = [];
  const cx = {
    spawn: (task) => tasks.push(task),
    notify() {},
    timer: { every: (_ms, task) => ticks.push(task) },
  };
  transport.exec = (...args) => processes.push(args);
  targets.push({ name: "PRIVATE_MACHINE", layout: "ready" });
  state.set(COLLECT_KEY, {
    schema: 1,
    machines: { local: { result: { system: { hostname: "PRIVATE_HOST", username: "PRIVATE_USER" } } } },
  });
  try {
    const owner = new HerdrControl();
    // Enable through the same nextCommand route used by Herdr.
    owner.init({ part: "nav" }, cx);
    state.set("herdr-control.machine", "workstation");
    const [listener] = tasks.splice(-1);
    listener(cx);
    commandWaiters.shift()(TOGGLE_DEMO_COMMAND);
    await Promise.resolve();
    assert.equal(state.get(DEMO_KEY), true);
    assert.equal(readDashboard(), getDemoData());

    const dashboard = new HerdrControl();
    dashboard.init({ part: "content" }, cx);
    dashboard.approvalError = "PRIVATE_APPROVAL";
    dashboard.spacesError = { scope: "list", message: "PRIVATE_GIT" };
    dashboard.healthChecks = { claude: { version: "PRIVATE_VERSION" } };
    owner.navTerminalError = "PRIVATE_NAV_ERROR";
    const fragments = [];
    for (const screen of ["overview", "spaces", "machines", "ports", "agents", "images", "approvals"]) {
      state.set("herdr-control.screen", screen);
      for (const tab of screen === "agents" ? ["now", "usage", "catalog"] : ["now"]) {
        state.set("herdr-control.agentsTab", tab);
        const content = renderedText(dashboard.render(cx));
        assert.match(content, /DEMO DATA/);
        if (screen === "overview") {
          for (const number of [1, 2, 3]) assert.match(content, new RegExp(`Claude Code #${number}`));
          assert.doesNotMatch(content, /^claude$/m);
        }
        if (screen === "images") {
          assert.match(content, /dashboard\.svg/);
          assert.match(content, /Viewed by the agent/);
        }
        if (screen === "machines") {
          assert.match(content, /postgres:16/);
          assert.match(content, /4\.5 TB/);
        }
        fragments.push(content);
      }
    }
    for (const part of ["aside", "status"]) {
      const mod = new HerdrControl();
      mod.init({ part }, cx);
      fragments.push(renderedText(mod.render(cx)));
    }
    const tabs = new Tabs();
    tabs.init();
    fragments.push(renderedText(tabs.render()));
    const phrases = new Phrases();
    phrases.init({}, cx);
    fragments.push(renderedText(phrases.render()));
    fragments.push(renderedText(owner.render(cx)));
    assert.doesNotMatch(fragments.join("\n"), /PRIVATE_/);
    assert.match(fragments.join("\n"), /Approve database migration/);
    assert.match(fragments.join("\n"), /Follow up/);
    assert.match(fragments.join("\n"), /Update api preview/);
    state.set(STREAM_KEY, true);
    assert.match(renderedText(owner.render(cx)), /machine-1/);

    dashboard.runAgentHealthChecks([{ id: "test", cmd: "never" }], cx);
    dashboard.createTerminalFromUi(null, "nav", cx);
    dashboard.returnToTerminal();
    phrases.load(cx);
    for (const tick of ticks) tick(cx);
    assert.equal(tasks.length, 1, "only the deferred live collector was queued");
    await tasks[0](cx);
    assert.deepEqual(processes, []);
    assert.deepEqual(hostReads, []);
    assert.deepEqual(calls, []);
    commandWaiters.shift()(TOGGLE_DEMO_COMMAND);
    await Promise.resolve();
    assert.equal(isDemo(), false);
    assert.equal(tasks.length, 2, "disabling demo immediately schedules a live refresh");
  } finally {
    setDemo(false);
    assert.equal(isDemo(), false);
    transport.exec = null;
    state.clear();
    targets.length = 0;
    commandWaiters.length = 0;
  }
});

test("the images viewer opens as a dialog overlay and the sidebar badge counts the focused terminal", () => {
  const cx = { spawn() {}, notify() {}, timer: { every() {} }, focus_handle: () => ({ focus() {} }) };
  setDemo(true);
  try {
    calls.length = 0;
    const content = new HerdrControl();
    content.init({ part: "content" }, cx);
    content.openImageViewer({ id: demoKey(1) });
    assert.deepEqual(calls.at(-1), ["openOverlay", {
      mod: "herdr-control", kind: "dialog", width: 0.95, height: 0.93, frame: "none",
      props: { part: "image-viewer", id: demoKey(1) },
    }]);

    const nav = new HerdrControl();
    nav.init({ part: "nav" }, cx);
    nav.height = 900;
    assert.match(renderedText(nav.render(cx)), /^4$/m, "four images belong to the focused demo terminal");

    const viewer = new HerdrControl();
    viewer.init({ part: "image-viewer", id: demoKey(1), overlay: "ov1" }, cx);
    viewer.viewer.area = { w: 900, h: 600 };
    const text = renderedText(viewer.render(cx));
    assert.match(text, /terminal-output\.svg/);
    assert.match(text, /1 of 4/);
    viewer.closeViewer();
    assert.deepEqual(calls.at(-1), ["closeOverlay", "ov1"]);
    viewer.stepViewer(1, cx);
    assert.equal(viewer.viewer.id, demoKey(2));
    const side = new HerdrControl();
    side.init({ part: "image-viewer", compare: [demoKey(2), demoKey(4)] }, cx);
    side.viewer.area = { w: 900, h: 600 };
    assert.match(renderedText(side.render(cx)), /Swap/);
    const rail = new HerdrControl();
    rail.init({ part: "aside" }, cx);
    assert.match(renderedText(rail.render(cx)), /^Images$/m);
  } finally {
    setDemo(false);
    calls.length = 0;
    state.clear();
  }
});

test("every viewer control redraws and changes the viewer state", () => {
  let notified = 0;
  const cx = { spawn() {}, notify() { notified += 1; }, timer: { every() {} }, focus_handle: () => ({ focus() {} }) };
  setDemo(true);
  try {
    const viewer = new HerdrControl();
    viewer.init({ part: "image-viewer", id: demoKey(1), overlay: "ov9" }, cx);
    viewer.viewer.area = { w: 900, h: 600 };
    const click = (id) => {
      const el = renderedElement(viewer.render(cx), id);
      assert.ok(el?.actions?.on_click, id + " is clickable");
      notified = 0;
      el.actions.on_click({}, cx);
      assert.ok(notified > 0, id + " redraws");
    };
    click("viewer-actual");
    assert.equal(viewer.viewer.mode, "actual");
    click("viewer-fit");
    assert.equal(viewer.viewer.mode, "fit");
    click("viewer-next");
    assert.equal(viewer.viewer.id, demoKey(2));
    click("viewer-prev");
    assert.equal(viewer.viewer.id, demoKey(1));
    calls.length = 0;
    viewer.render(cx);
    renderedElement(viewer.render(cx), "viewer-close").actions.on_click({}, cx);
    assert.deepEqual(calls.at(-1), ["closeOverlay", "ov9"]);

    const pair = new HerdrControl();
    pair.init({ part: "image-viewer", compare: [demoKey(2), demoKey(4)] }, cx);
    pair.viewer.area = { w: 900, h: 600 };
    notified = 0;
    renderedElement(pair.render(cx), "viewer-swap").actions.on_click({}, cx);
    assert.deepEqual(pair.viewer.compare, [demoKey(4), demoKey(2)]);
    renderedElement(pair.render(cx), "viewer-single").actions.on_click({}, cx);
    assert.equal(pair.viewer.compare, null);
    assert.equal(pair.viewer.id, demoKey(4));
    assert.ok(notified >= 2);
  } finally {
    setDemo(false);
    calls.length = 0;
    state.clear();
  }
});

test("the Images button of the tab bar needs an aside block and toggles it", () => {
  const withAside = JSON.parse(JSON.stringify(controlLayout));
  const find = (node, id) => node?.id === id ? node : (node?.children ?? []).map((c) => find(c, id)).find(Boolean) ?? null;
  const aside = find(withAside, "aside");
  assert.equal(aside.content.mod, "herdr-control");
  assert.equal(aside.content.props.part, "aside");
  try {
    state.set("layout", "herdr-control");
    state.set("test.layout", withAside);
    const tabs = new Tabs();
    tabs.init();
    const button = renderedElement(tabs.render(), "panel-images");
    assert.ok(button, "drawn when the layout has the rail");
    calls.length = 0;
    button.actions.on_click({}, {});
    assert.deepEqual(calls.at(-1), ["layout.show", { id: "aside" }]);
    aside.hidden = false;
    state.set("herdr-control.view", "terminal");
    renderedElement(tabs.render(), "panel-images").actions.on_click({}, {});
    assert.deepEqual(calls.at(-1), ["layout.hide", { id: "aside" }]);
    state.set("test.layout", { ...withAside, children: [] });
    assert.equal(renderedElement(tabs.render(), "panel-images"), null);
    state.set("test.layout", withAside);
    state.set("herdr-control.demo", true);
    assert.equal(renderedElement(tabs.render(), "panel-images"), null, "demo mode draws no panel buttons");
  } finally {
    state.clear();
    calls.length = 0;
  }
});

test("the catalog uses the default until a local override is available", async () => {
  assert.equal(await loadCatalog(), CATALOG);
  localCatalogAvailable = true;
  try {
    assert.deepEqual(await loadCatalog(), []);
  } finally {
    localCatalogAvailable = false;
  }
});

test("collector validation keeps usable fields and drops bad types, oversized arrays and NaN", () => {
  const entry = {
    version: 1,
    system: { hostname: "workstation", cpu_pct: NaN, uptime_s: Infinity, cpu_cores: "8", os: "x".repeat(501) },
    tailscale: {
      self: { name: "workstation", ip: [] },
      peers: { length: 1 },
      serve: [],
    },
    ports: [
      null,
      { port: "80" },
      { port: 65536 },
      { port: 443, access: "public", process: false, addr: "127.0.0.1" },
    ],
    network: { days: Array(2001).fill({ date: "2026-11-20", rx_b: 1, tx_b: 2 }), source: "counters" },
    limits: { claude: { five: { remaining: 101 }, week: { remaining: 42 } } },
    usage: { days: [{ date: "2026-11-20", provider: "codex", input: 100, output: NaN }] },
    errors: ["read failed", { message: "wrong type" }],
    notes: ["claude: 2 files pending", 5, "x".repeat(501)],
    secret: "unknown field",
  };
  assert.deepEqual(validateCollectorResult(entry), {
    version: 1,
    system: { hostname: "workstation" },
    tailscale: { self: { name: "workstation" }, serve: [] },
    ports: [{ port: 443, access: "public", addr: "127.0.0.1" }],
    network: { source: "counters" },
    limits: { claude: { week: { remaining: 42 } } },
    usage: { days: [{ date: "2026-11-20", provider: "codex", input: 100 }] },
    errors: ["read failed"],
    notes: ["claude: 2 files pending"],
  });
  assert.equal(validateCollectorResult({ version: 1, tailscale: { serve: {} }, ports: "bogus", errors: [], notes: [] }), null);
  assert.equal(validateCollectorResult({ notes: Array(2001).fill("claude: 2 files pending") }), null);
  assert.equal(validateCollectorResult({ system: { cpu_pct: NaN }, ports: Array(2001).fill({ port: 1 }) }), null);
  for (const value of [null, [], {}, "broken"]) assert.equal(validateCollectorResult(value), null);
  assert.deepEqual(validateCollectorResult({ ports: [] }), { ports: [] });
  const partial = validateCollectorResult({ ports: [{ port: 80, access: "bogus" }] });
  assert.equal(summarizePorts(partial.ports, [])[0].access, "unknown");
});

test("collector uses the remote profile and discards invalid results per machine", async () => {
  const docker = {
    docker_ps_rc: 0,
    docker_ps: '{"ID":"ab12","Names":"web","State":"running","Ports":"127.0.0.1:8080->80/tcp"}',
  };
  const notes = ["claude: 2 files pending"];
  const calls = [];
  const jobs = [];
  targets.push({ name: "good", layout: "ready" }, { name: "bad", layout: "ready" });
  state.set(COLLECT_KEY, { machines: { bad: { result: { system: { hostname: "old" } }, at: 1 } } });
  transport.exec = (command, argv, options) => {
    calls.push({ command, argv, options });
    if (options.on === "good" && command === "python3") return Promise.resolve({ code: 1 });
    const result = options.on === "bad"
      ? { tailscale: { peers: "wrong" }, system: { cpu_pct: "invalid" } }
      : { ports: [], docker, notes, usage: { days: [] }, live: [], installed: { codex: true }, remote: {} };
    return Promise.resolve({ code: 0, stdout: JSON.stringify(result) });
  };
  try {
    startCollector("nav", { timer: { every() {} }, spawn: (job) => jobs.push(job()) });
    await Promise.all(jobs);
    assert.equal(calls.length, 4);
    for (const { command, argv, options } of calls) {
      assert.deepEqual(argv, [
        ...(command === "py" ? ["-3"] : []),
        "-I", "-c", COLLECTOR_BOOTSTRAP,
        ...(options.on ? ["--remote"] : []),
      ]);
    }
    assert.deepEqual(collectedEntry("bad"), { result: null, at: null, error: INVALID_COLLECTOR_RESULT });
    assert.deepEqual(collectedEntry("good").result, { ports: [], docker, notes });
    const localEntry = collectedEntry();
    assert.deepEqual(localEntry.result.usage, { days: [] });
    assert.deepEqual(localEntry.result.notes, notes);
    const { models } = buildMachineModels({
      machinesList: targets, collectEntries: [
        { machine: "good", ...collectedEntry("good") },
        { machine: "bad", ...collectedEntry("bad") },
      ], localEntry,
    });
    assert.equal(models.find((m) => m.key === "good").remote.containers[0].name, "web");
    assert.equal(models.find((m) => m.key === "good").collectError, null);
    assert.equal(models.find((m) => m.key === "bad").collectError, INVALID_COLLECTOR_RESULT);
  } finally {
    targets.length = 0;
    transport.exec = null;
    state.clear();
  }
});

test("streaming hides raw values and only renders validated Docker port labels", () => {
  const path = "C:\\Users\\private-user";
  const title = "private title";
  const argv = "tool --token private";
  const rawPorts = { portsRaw: "192.0.2.1:3000" };
  assert.equal(maskPath(path), path);
  assert.equal(maskTitle(title), title);
  assert.equal(formatDockerPortsDisplay(rawPorts), rawPorts.portsRaw);

  state.set(STREAM_KEY, true);
  try {
    assert.equal(maskPath(path), "hidden");
    assert.equal(maskText(argv), "hidden");
    assert.equal(maskTitle(title), "terminal");
    assert.equal(maskBranch("private-user/branch"), "branch");
    assert.equal(maskError(`Permission denied: ${path}`), "Command failed");
    assert.equal(maskIp("192.0.2.1"), "•••");
    assert.equal(maskUser("private-user@local"), "•••@machine-1");
    assert.equal(maskHost("secret-host"), "machine-?");
    assert.equal(maskContainer("private", 1), "container-2");
    assert.equal(maskText("—"), "—");
    assert.equal(formatDockerPortsDisplay(rawPorts), "hidden");
    assert.equal(formatDockerPortsDisplay({
      ...rawPorts,
      publishedPorts: [
        { hostAddr: "192.0.2.1", hostPort: "3000", containerPort: "80/tcp" },
        { hostPort: "private-host", containerPort: "80/tcp" },
        { hostPort: "3000", containerPort: "private-user" },
        { hostPort: "65536", containerPort: "80/tcp" },
      ],
    }), "•••:3000→80/tcp");
  } finally {
    state.delete(STREAM_KEY);
  }
});

test("formats compact token counts, estimates and missing values", () => {
  assert.equal(formatTokens(1_200_000), "1.2M tok");
  assert.equal(formatTokens(23_000, { estimated: true }), "~23K tok");
  assert.equal(formatTokens(1_410_000_000, { unit: false }), "1.4B");
  assert.equal(formatTokens(25), "25 tok");
  assert.equal(formatTokens(0), "0 tok");
  assert.equal(formatTokens(undefined), "—");
  assert.equal(formatTokens(null, { estimated: true }), "—");
});

test("formats singular and plural counts", () => {
  assert.equal(countLabel(1, "terminal"), "1 terminal");
  assert.equal(countLabel(0, "terminal"), "0 terminals");
  assert.equal(countLabel(2, "terminal"), "2 terminals");
});

test("usage rows combine today's machine tokens with the newest provider limits", () => {
  const now = new Date(2026, 10, 20, 12);
  const nowS = now.getTime() / 1000;
  const reset = nowS + 130 * 60;
  const date = "2026-11-20";
  const entries = [
    { result: null },
    { result: {
      limits: {
        claude: { five: { remaining: 92, resets_at: null }, read_at: nowS - 600 },
        codex: { five: null, week: { remaining: 0, resets_at: reset } },
      },
      usage: { days: [
        { date, provider: "claude", input: 900_000 },
        { date, provider: "antigravity", input: 2615, output: 403, cache_read: 6981 },
        { date, provider: "opencode", input: 100 },
        { date: "2026-11-19", provider: "claude", input: 900_000 },
      ] },
    } },
    { result: {
      limits: {
        claude: { five: { remaining: 87, resets_at: reset }, week: { remaining: 46 }, read_at: nowS - 60 },
        opencode: { five: { remaining: 57 } },
      },
      usage: { days: [{ date, provider: "claude", output: 200_000, cache_read: 80_000, cache_write: 20_000 }] },
    } },
  ];
  assert.deepEqual(buildUsageRows(entries, now), [
    {
      id: "claude", label: "Claude", five: 87, week: 46,
      windows: [
        { key: "five", label: "5h", name: "5 hours", short: "5h", separate: false, remaining: 87, resets_at: reset, read_at: nowS - 60, countdown: "2h 10m" },
        { key: "week", label: "week", name: "Week", short: "week", separate: false, remaining: 46, resets_at: undefined, read_at: nowS - 60, countdown: "—" },
      ],
      countdown: "2h 10m", tokens: "1.2M tok",
    },
    {
      id: "codex", label: "Codex", five: null, week: 0,
      windows: [{ key: "week", label: "week", name: "Week", short: "week", separate: false, remaining: 0, resets_at: reset, read_at: undefined, countdown: "2h 10m" }],
      countdown: "—", tokens: "—",
    },
    { id: "antigravity", label: "Antigravity", five: null, week: null, countdown: "—", tokens: "~10K tok" },
    {
      id: "opencode", label: "OpenCode", five: 57, week: null,
      windows: [{ key: "five", label: "5h", name: "5 hours", short: "5h", separate: false, remaining: 57, resets_at: undefined, read_at: undefined, countdown: "—" }],
      countdown: "—", tokens: "100 tok",
      goSpend: {
        usd: 0, capUsd: 80, periodStart: "2026-10-24", partial: true,
        label: "≥~$0.00 / $80 this period (est.)",
      },
    },
  ]);
  assert.equal(summarizeUsageTokens(entries, date).total, 1_210_099);
  assert.equal(summarizeUsageTokens(entries, date).estimated, true);
  assert.equal(summarizeUsageTokens(entries.slice(0, 1), date).total, null);
  assert.equal(summarizeUsageTokens(entries, "2026-11-18").total, 0);
  assert.equal(buildUsageRows(entries, new Date(reset * 1000 + 1))[0].countdown, "—");
});

test("usage rows include installed providers with no tokens and keep Codex windows automatic", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const entries = [{ result: {
    installed: { claude: true, codex: true, agy: true, opencode: true },
    limits: {
      claude: { five: { remaining: 50, resets_at: nowS + 3600 }, read_at: nowS - 7 * 3600 },
      codex: { month: { remaining: 27, resets_at: nowS + 12 * 86400 + 4 * 3600, window_minutes: 43200 }, read_at: nowS },
      antigravity: {
        five: { remaining: 82, resets_at: nowS + 4 * 3600 + 23 * 60 },
        week: { remaining: 95, resets_at: nowS + 6 * 86400 + 22 * 3600 },
        read_at: nowS,
      },
      opencode: { reached: { window: "monthly", resets_at: nowS + 3600 }, source: "log" },
    },
  } }];
  const rows = buildUsageRows(entries, now);
  assert.deepEqual(rows.map((row) => row.id), ["claude", "codex", "antigravity", "opencode"]);
  assert.deepEqual(rows[1].windows.map(({ label, remaining, countdown }) => [label, remaining, countdown]), [["30d", 27, "12d 4h"]]);
  assert.equal(rows[1].week, null);
  assert.deepEqual(
    rows[2].windows.map(({ label, remaining, countdown }) => [label, remaining, countdown]),
    [["5h", 82, "4h 23m"], ["week", 95, "6d 22h"]],
  );
  assert.match(rows[3].limitNotice, /monthly limit reached/);
  assert.deepEqual(buildUsageRows([{ result: { installed: { opencode: false } } }], now), []);
});

test("usage windows are always ordered 5h, week, then longer windows for every provider", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const entries = [{ result: {
    installed: { claude: true, codex: true, agy: true },
    limits: {
      antigravity: {
        week: { remaining: 90, resets_at: nowS + 86400 },
        five: { remaining: 75, resets_at: nowS + 3600 },
      },
      codex: {
        month: { remaining: 20, resets_at: nowS + 30 * 86400, window_minutes: 43200 },
        week: { remaining: 60, resets_at: nowS + 7 * 86400, window_minutes: 10080 },
        five: { remaining: 80, resets_at: nowS + 3600, window_minutes: 300 },
      },
    },
  } }];
  const rows = buildUsageRows(entries, now);
  const agy = rows.find((row) => row.id === "antigravity");
  assert.deepEqual(agy.windows.map((w) => w.label), ["5h", "week"]);
  const codex = rows.find((row) => row.id === "codex");
  assert.deepEqual(codex.windows.map((w) => w.label), ["5h", "week", "30d"]);
});

test("Claude per-model windows keep their label and stay out of the account-wide week slot", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const raw = {
    version: 1,
    generated_at: now.toISOString(),
    installed: { claude: true },
    limits: { claude: {
      five: { remaining: 50, resets_at: nowS + 3600 },
      week: { remaining: 40, resets_at: nowS + 6 * 86400 },
      week_fable: {
        remaining: 30, resets_at: nowS + 6 * 86400,
        window_minutes: 10080, label: "Fable week",
      },
      source: "cli",
      read_at: nowS,
    } },
  };
  const clean = validateCollectorResult(raw);
  assert.equal(clean.limits.claude.week_fable.label, "Fable week");
  const row = buildUsageRows([{ machine: null, result: clean }], now).find((item) => item.id === "claude");
  assert.deepEqual(row.windows.map((window) => window.label), ["5h", "week", "Fable week"]);
  assert.deepEqual(row.windows.map((window) => window.key), ["five", "week", "week_fable"]);
  assert.equal(row.five, 50);
  assert.equal(row.week, 40);
});

test("Claude windows round fractional remaining to whole percentages", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const raw = {
    version: 1,
    generated_at: now.toISOString(),
    installed: { claude: true },
    limits: { claude: {
      five: { remaining: 68.6, resets_at: nowS + 3600 },
      week_fable: {
        remaining: 69.4, resets_at: nowS + 6 * 86400,
        window_minutes: 10080, label: "Fable week",
      },
      read_at: nowS,
    } },
  };
  const clean = validateCollectorResult(raw);
  assert.equal(clean.limits.claude.five.remaining, 68.6);
  const row = buildUsageRows([{ machine: null, result: clean }], now).find((item) => item.id === "claude");
  assert.equal(row.five, 69);
  assert.equal(row.windows.find((window) => window.key === "five").remaining, 69);
  assert.equal(row.windows.find((window) => window.key === "week_fable").remaining, 69);
});

test("Claude records without model windows keep the old two-window shape", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const result = {
    installed: { claude: true },
    limits: { claude: {
      five: { remaining: 50, resets_at: nowS + 3600 },
      week: { remaining: 40, resets_at: nowS + 6 * 86400 },
      read_at: nowS,
    } },
  };
  const row = buildUsageRows([{ machine: null, result }], now).find((item) => item.id === "claude");
  assert.deepEqual(row.windows.map((window) => window.label), ["5h", "week"]);
  assert.equal(row.five, 50);
  assert.equal(row.week, 40);
});

test("collector validation drops bad Claude window labels but keeps the window", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const raw = (label) => ({
    version: 1,
    generated_at: now.toISOString(),
    installed: { claude: true },
    limits: { claude: {
      five: { remaining: 50, resets_at: nowS + 3600 },
      week: { remaining: 40, resets_at: nowS + 6 * 86400 },
      week_fable: {
        remaining: 30, resets_at: nowS + 6 * 86400, window_minutes: 10080, label,
      },
      read_at: nowS,
    } },
  });
  for (const label of ["x".repeat(33), 42, null, ["Fable"]]) {
    const clean = validateCollectorResult(raw(label));
    assert.equal(clean.limits.claude.week_fable.label, undefined);
    assert.equal(clean.limits.claude.week_fable.remaining, 30);
    const row = buildUsageRows([{ machine: null, result: clean }], now).find((item) => item.id === "claude");
    assert.ok(row.windows.every((window) => typeof window.label === "string"));
    assert.ok(!row.windows.some((window) => window.label === "x".repeat(33)));
  }
  const exact = validateCollectorResult(raw("x".repeat(32)));
  assert.equal(exact.limits.claude.week_fable.label, "x".repeat(32));
});

test("formatStaleAge and usage rows show staleness when limits are older than 15 minutes", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;

  assert.equal(formatStaleAge(nowS, nowS), null);
  assert.equal(formatStaleAge(nowS - 900, nowS), null);
  assert.equal(formatStaleAge(nowS - 901, nowS), "15m ago");
  assert.equal(formatStaleAge(nowS - 36 * 60, nowS), "36m ago");
  assert.equal(formatStaleAge(nowS - 2 * 3600, nowS), "2h ago");
  assert.equal(formatStaleAge(nowS - 26 * 3600, nowS), "1d ago");

  const entries = [{ result: {
    installed: { claude: true, agy: true },
    limits: {
      claude: { five: { remaining: 50, resets_at: nowS + 3600 }, read_at: nowS - 36 * 60 },
      antigravity: {
        five: { remaining: 80, resets_at: nowS + 3600 },
        read_at: nowS - 5 * 60,
      },
    },
  } }];
  const rows = buildUsageRows(entries, now);
  assert.equal(rows.find((r) => r.id === "claude")?.staleAge, "36m ago");
  assert.equal(rows.find((r) => r.id === "antigravity")?.staleAge, undefined);
});

test("live collector shape keeps Codex 30d window and installed OpenCode through validation", () => {
  const now = new Date("2026-11-21T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const raw = {
    version: 1,
    generated_at: now.toISOString(),
    installed: { claude: true, opencode: true, codex: true, agy: true, pi: false, gemini: false },
    limits: {
      claude: null,
      codex: {
        month: { remaining: 20.0, resets_at: nowS + 2 * 86400 + 5 * 3600, window_minutes: 43200 },
        five: null,
        week: null,
        source: "file",
        read_at: nowS - 60,
      },
      antigravity: {
        five: { remaining: 82.8, resets_at: nowS + 4 * 3600 + 23 * 60 },
        week: { remaining: 95.1, resets_at: nowS + 6 * 86400 + 22 * 3600 },
        source: "cli",
        read_at: nowS - 60,
      },
      opencode: null,
    },
    usage: { days: [] },
  };
  const clean = validateCollectorResult(raw);
  assert.equal(clean.installed.opencode, true);
  assert.equal(clean.limits.codex.month.window_minutes, 43200);
  const rows = buildUsageRows([{ machine: null, result: clean }], now);
  assert.deepEqual(rows.map((row) => row.id), ["claude", "codex", "antigravity", "opencode"]);
  assert.deepEqual(
    rows[1].windows.map(({ label, remaining, countdown }) => [label, remaining, countdown]),
    [["30d", 20, "2d 5h"]],
  );
  assert.equal(rows[3].five, null);
  assert.equal(rows[3].week, null);
  assert.equal(rows[3].tokens, "—");
});

test("the Tailnet card becomes one line below 700 px", () => {
  for (const height of [700, 899.5, 1150]) assert.deepEqual(sidebarLayout(height), { tailnetCompact: false });
  for (const height of [1, 699.5, 0, -1, null, undefined, NaN, Infinity]) {
    assert.deepEqual(sidebarLayout(height), { tailnetCompact: true });
  }
});

test("sidebar list budget subtracts fixed sections and only scrolls below the minimum", () => {
  const sections = { headerHeight: 304, controlsHeight: 67, insetHeight: 48, minListHeight: 22 };
  for (const [height, footerHeight, listHeight, scroll] of [
    [1152, 541, 192, false],
    [824, 255, 150, false],
    [824, 232, 173, false],
    [699, 158, 122, false],
    [599, 158, 22, false],
    [598, 158, 22, true],
    [824, null, 22, false],
  ]) {
    assert.deepEqual(sidebarListBudget({ ...sections, height, footerHeight }), { listHeight, scroll });
  }
  assert.deepEqual(
    sidebarListBudget({ ...sections, height: 824, footerHeight: 255, controlsHeight: 101, insetHeight: 72 }),
    { listHeight: 92, scroll: false },
  );
});

test("the terminal preview budgets each header with a tab and reserves a row for overflow", () => {
  const { spacesList } = getDemoData(new Date());
  for (const [height, expectedTabs, expectedHidden] of [
    [null, [], 5],
    [22, [], 5],
    [71.9, [], 5],
    [72, [1], 4],
    [99.9, [1], 4],
    [100, [2], 3],
    [149.9, [2], 3],
    [150, [2, 1], 2],
    [177.9, [2, 1], 2],
    [178, [2, 2], 1],
    [201.9, [2, 2], 1],
    [202, [2, 2, 1], 0],
  ]) {
    const { groups, totalTabs, hiddenTabs } = sidebarTerminalPreview(spacesList, height);
    assert.deepEqual(groups.map(({ tabs }) => tabs.length), expectedTabs);
    assert.deepEqual(groups.map(({ space }) => space.id), spacesList.slice(0, expectedTabs.length).map(({ id }) => id));
    assert.equal(totalTabs, 5);
    assert.equal(hiddenTabs, expectedHidden);
  }
});

test("empty spaces do not consume rows in the terminal preview", () => {
  const empty = { id: "empty", tabs: [] };
  const space = { id: "with-tab", tabs: [{ id: "tab" }] };
  assert.deepEqual(sidebarTerminalPreview([empty, {}, space], 104), {
    groups: [{ space, tabs: space.tabs }],
    totalTabs: 1,
    hiddenTabs: 0,
  });
  assert.deepEqual(sidebarTerminalPreview([empty], 192), { groups: [], totalTabs: 0, hiddenTabs: 0 });
});

const usageNow = new Date(2026, 10, 20, 12);
const usageNowS = usageNow.getTime() / 1000;
const usageCard = (limits, installed = {}) => buildUsageCard(buildUsageRows([
  { machine: null, result: validateCollectorResult({ version: 1, limits, installed }) },
], usageNow), usageNow);
const limitOf = (remaining, minutes, extra = {}) => ({ remaining, resets_at: usageNowS + minutes * 60, read_at: usageNowS, ...extra });

test("sidebar Auto uses today's tokens even for free models, never installation or history alone", () => {
  const entries = [{ result: {
    installed: { claude: true, codex: true, agy: false, opencode: false },
    limits: { claude: { problem: "not signed in" } },
    usage: { days: [
      { provider: "claude", date: "2026-11-19", input: 20 },
      { provider: "codex", date: "2026-11-20", input: 0 },
      { provider: "antigravity", date: "2026-11-20", output: 3 },
      { provider: "opencode", date: "2026-11-20", model: "fixture-free", input: 5, cost: 0 },
    ] },
  } }];
  const rows = (modes) => buildUsageRows(entries, usageNow, modes);
  assert.deepEqual(rows({}).map(({ id, tokens }) => [id, tokens]),
    [["antigravity", "~3 tok"], ["opencode", "5 tok"]]);
  assert.deepEqual(rows({ claude: true, opencode: ["hidden"] }), rows({}));
  assert.deepEqual(rows({ claude: "always", antigravity: "hidden", opencode: "hidden" }).map(r => r.id), ["claude"]);
  assert.deepEqual(rows().map(r => r.id), ["claude", "codex"], "Agents is unchanged");
  const [absent] = buildUsageCard(buildUsageRows([{ result: { usage: { days: [] } } }], usageNow,
    { opencode: "always" }), usageNow);
  assert.deepEqual([absent.today, absent.line.value, absent.limits], ["— today", "—", []]);
});

test("sidebar Auto expires quotas and notices, including standalone blocks", () => {
  const result = validateCollectorResult({ version: 1, limits: {
    claude: { week_model: groupWeek(100, "Model") },
    codex: { reached: { until: usageNowS + 60 } },
    antigravity: { five: limitOf(0, 1) },
    opencode: { reached: { window: "weekly", resets_at: usageNowS + 60 } },
  } });
  const ids = (minutes, modes = {}) => buildUsageRows([{ result }],
    new Date(usageNow.getTime() + minutes * 60000), modes).map(row => row.id);
  assert.deepEqual(ids(0), ["claude", "codex", "antigravity", "opencode"]);
  assert.deepEqual(ids(0, { codex: "hidden", claude: "hidden" }), ["antigravity", "opencode"]);
  assert.deepEqual(ids(1), ["claude"]);
  assert.deepEqual(ids(4000), []);
  assert.deepEqual(ids(4000, { codex: "always" }), ["codex"]);
});

test("demo Usage settings survive restart and remain reachable with every provider hidden", () => {
  const cx = { spawn() {}, notify() {}, timer: { every() {} } };
  const saved = new Map([["herdr-control.usageVisibility.codex", "invalid"]]);
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value),
  } });
  function start(part = "panel") {
    state.clear();
    setDemo(true);
    const panel = new HerdrControl();
    panel.init({ part }, cx);
    return id => renderedElement(panel.render(cx), id);
  }
  try {
    let get = start();
    get("usage-popover").actions.on_open_change(true, cx);
    get("usage-providers").actions.on_click(null, cx);
    assert.match(renderedText(get("usage-codex-auto")), /selected/);
    for (const id of ["claude", "codex", "antigravity", "opencode"]) {
      get(`usage-${id}-hidden`).actions.on_click(null, cx);
      assert.equal(get(`usage-program-${id}`), null);
    }
    assert.equal(get("sidebar-usage").layout.height, 34);
    get = start("nav");
    assert.equal(get("sidebar-usage").layout.height, 34);
    assert.doesNotMatch(renderedText(get("sidebar-usage")), /Claude|Codex|Antigravity|OpenCode/);
    get("usage-popover").actions.on_open_change(true, cx);
    get("usage-providers").actions.on_click(null, cx);
    get("usage-codex-always").actions.on_click(null, cx);
    assert.ok(get("usage-refresh"));
    assert.ok(get("usage-program-codex"));
    assert.equal(get("usage-program-claude"), null);
    assert.equal(saved.get("herdr-control.usageVisibility.codex"), "always");
    localStorage.setItem = () => { throw new Error("storage unavailable"); };
    get("usage-claude-auto").actions.on_click(null, cx);
    assert.ok(get("usage-program-claude"));
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
    state.clear();
  }
});

const closedRows = (item) => item.rows.map(({ label, value, tone }) => [label, value, tone]);
const groupWeek = (remaining, group) => limitOf(remaining, 4000, { window_minutes: 10080, group });

test("the closed card names 5h and week, each with its own color", () => {
  const card = usageCard({
    claude: { five: limitOf(93, 60), week: limitOf(61, 4000), read_at: usageNowS },
    codex: { five: limitOf(80, 60), week: limitOf(13, 4000), read_at: usageNowS },
    antigravity: { five: limitOf(0, 60, { group: "Gemini" }), week: limitOf(26, 4000, { group: "Gemini" }), read_at: usageNowS },
  });
  assert.deepEqual(card.map(closedRows), [
    [["5h", "93%", "ok"], ["week", "61%", "ok"]],
    [["5h", "80%", "ok"], ["week", "13%", "scarce"]],
    [["5h", "0%", "out"], ["week", "26%", "ok"]],
  ]);
  assert.deepEqual(card.map(({ line }) => [line.label, line.value]), [["week", "61%"], ["week", "13%"], ["5h", "0%"]]);
  assert.equal(tightestProgram(card).id, "antigravity");
  assert.equal(tightestProgram([]), null);
  assert.equal(describeUsage(card), "Claude · 5h 93% · week 61%\nCodex · 5h 80% · week 13%\nAntigravity · 5h 0% · week 26%");
});

test("Claude's week of a single model always has the third row, and only the tightest further limit", () => {
  const claude = (extra) => usageCard({ claude: {
    five: limitOf(93, 60), week: limitOf(61, 4000), ...extra, read_at: usageNowS,
  } })[0];
  const main = [["5h", "93%", "ok"], ["week", "61%", "ok"]];
  assert.deepEqual(closedRows(claude({})), main);
  assert.deepEqual(closedRows(claude({ week_fable: groupWeek(71, "Fable") })), [...main, ["Fable", "71%", "ok"]]);
  // The rule holds for any model, and for one whose number is unknown.
  assert.deepEqual(closedRows(claude({ week_new: groupWeek(100, "New") })), [...main, ["New", "100%", "ok"]]);
  assert.deepEqual(closedRows(claude({ week_fable: groupWeek(null, "Fable") })), [...main, ["Fable", "—", "unknown"]]);
  assert.deepEqual(closedRows(claude({ week_fable: groupWeek(71, "Fable"), week_opus: groupWeek(40, "Opus") })),
    [...main, ["Opus", "40%", "ok"]]);
  // Another further limit takes the row only when it is scarce and tighter.
  const month = (remaining) => limitOf(remaining, 9000, { window_minutes: 43200 });
  assert.deepEqual(closedRows(claude({ week_fable: groupWeek(71, "Fable"), month: month(26) })), [...main, ["Fable", "71%", "ok"]]);
  assert.deepEqual(closedRows(claude({ week_fable: groupWeek(71, "Fable"), month: month(20) })), [...main, ["month", "20%", "scarce"]]);
  assert.deepEqual(closedRows(claude({ week_fable: groupWeek(10, "Fable"), month: month(20) })), [...main, ["Fable", "10%", "scarce"]]);
  assert.deepEqual(closedRows(claude({ week_fable: groupWeek(25, "Fable") })), [...main, ["Fable", "25%", "scarce"]]);
  const both = claude({ week_fable: groupWeek(25, "Fable"), week_opus: groupWeek(4, "Opus") });
  assert.deepEqual(closedRows(both), [...main, ["Opus", "4%", "scarce"]]);
  assert.equal(describeUsage([both]), "Claude · 5h 93% · week 61% · Week, Opus 4%");
  // A low window names the tightest limit, whichever it is.
  assert.equal(claude({ week_fable: groupWeek(40, "Fable") }).line.label, "Fable");
});

test("a model's week of another program gets a third row only at 25% or below", () => {
  const codex = (remaining) => closedRows(usageCard({ codex: {
    five: limitOf(93, 60), week: limitOf(61, 4000), week_spark: groupWeek(remaining, "Spark"), read_at: usageNowS,
  } })[0]);
  assert.deepEqual(codex(26).map(([label]) => label), ["5h", "week"]);
  assert.deepEqual(codex(25).at(-1), ["Spark", "25%", "scarce"]);
});

test("Antigravity's two rows are the Gemini group, the other group is a third row when scarce", () => {
  const agy = (remaining) => usageCard({ antigravity: {
    five: limitOf(89, 60, { group: "Gemini" }), week: limitOf(72, 4000, { group: "Gemini" }),
    five_claude_and_gpt: limitOf(100, 60, { window_minutes: 300, group: "Claude and GPT" }),
    week_claude_and_gpt: groupWeek(remaining, "Claude and GPT"), read_at: usageNowS,
  } })[0];
  assert.deepEqual(closedRows(agy(96)).map(([label]) => label), ["5h", "week"]);
  assert.deepEqual(closedRows(agy(18)), [["5h", "89%", "ok"], ["week", "72%", "ok"], ["Cl/GPT", "18%", "scarce"]]);
});

test("a limit the program does not have gets no row, an unknown one a dash", () => {
  const codex = (limits) => closedRows(usageCard({ codex: { ...limits, read_at: usageNowS } })[0]);
  assert.deepEqual(codex({ five: null, week: limitOf(60, 4000) }), [["week", "60%", "ok"]]);
  assert.deepEqual(codex({ five: { remaining: null, resets_at: null }, week: limitOf(60, 4000) }),
    [["5h", "—", "unknown"], ["week", "60%", "ok"]]);
  // A plan with neither 5h nor week still shows the limit it has.
  assert.deepEqual(codex({ month: limitOf(80, 4000, { window_minutes: 43200 }) }), [["month", "80%", "ok"]]);
});

test("OpenCode's month appears when it is scarce or its log names it as reached", () => {
  const opencode = (limits) => closedRows(usageCard({ opencode: limits })[0]);
  const windows = (month) => ({
    five: limitOf(55, 60, { window_minutes: 300 }), week: limitOf(40, 4000, { window_minutes: 10080 }),
    month: limitOf(month, 9000, { window_minutes: 43200 }), source: "api", read_at: usageNowS,
  });
  const reached = (window) => ({ reached: { window, resets_at: usageNowS + 9000 } });
  const main = [["5h", "55%", "ok"], ["week", "40%", "ok"]];
  assert.deepEqual(opencode(windows(26)), main);
  assert.deepEqual(opencode(windows(20)), [...main, ["month", "20%", "scarce"]]);
  assert.deepEqual(opencode({ ...windows(90), ...reached("monthly") }), [...main, ["month", "0%", "out"]]);
  assert.deepEqual(opencode({ ...reached("monthly"), source: "log" }),
    [["5h", "—", "unknown"], ["week", "—", "unknown"], ["month", "0%", "out"]]);
  assert.deepEqual(opencode({ ...reached("weekly"), source: "log" }), [["5h", "—", "unknown"], ["week", "0%", "out"]]);
});

test("the closed card gives way: rows, then one named limit per program, then one program", () => {
  const card = usageCard({
    claude: { five: limitOf(93, 60), week: limitOf(61, 4000), read_at: usageNowS },
    codex: { five: limitOf(80, 60), week: limitOf(13, 4000), week_spark: groupWeek(20, "GPT-5.3-Codex-Spark"), read_at: usageNowS },
  });
  const shape = (available, options) => {
    const { form, height, programs } = fitUsageCard(card, available, options);
    return [form, height, programs.map(({ rows }) => rows.map(({ label, value }) => `${label} ${value}`))];
  };
  const rows = ["rows", 113, [["5h 93%", "week 61%"], ["5h 80%", "week 13%", "Spark 20%"]]];
  const lines = ["lines", 54, [["week 61%"], ["week 13%"]]];
  assert.deepEqual(shape(113), rows);
  assert.deepEqual(shape(112.9), lines);
  assert.deepEqual(shape(54), lines);
  assert.deepEqual(shape(53.9), ["one", 34, [["week 13%"]]]);
  assert.deepEqual(shape(0), ["one", 34, [["week 13%"]]]);
  // The rail shortens the names and puts a longer one above its percent.
  assert.deepEqual(shape(200, { narrow: true }), ["rows", 200, [["5h 93%", "wk 61%"], ["5h 80%", "wk 13%", "Spark 20%"]]]);
  assert.deepEqual(shape(199, { narrow: true }), ["lines", 109, [["wk 61%"], ["wk 13%"]]]);
  assert.deepEqual(shape(108, { narrow: true }), ["one", 59, [["wk 13%"]]]);
  assert.equal(fitUsageCard([], 500), null);
});

test("the Usage card has no room until the fixed parts are measured, and the list keeps its reserve", () => {
  assert.equal(usageCardRoom({ height: 900, fixedHeights: [300, null], listHeight: 100 }), 0);
  assert.equal(usageCardRoom({ height: null, fixedHeights: [300], listHeight: 100 }), 0);
  assert.equal(usageCardRoom({ height: 900, fixedHeights: [300, 200], listHeight: 100 }), 300);
  assert.equal(usageCardRoom({ height: 500, fixedHeights: [300, 200], listHeight: 100 }), 0);
  assert.equal(sidebarListReserve([]), 26);
  assert.equal(sidebarListReserve([{ id: "a", tabs: [{ id: "t" }] }]), 46);
  assert.equal(sidebarListReserve(getDemoData(new Date()).spacesList), 100);
});

test("the narrow rail names its limits too and shrinks by measured height", () => {
  const cx = { spawn() {}, notify() {}, timer: { every() {} } };
  state.set("test.layout", controlLayout);
  setDemo(true);
  try {
    const nav = new HerdrControl();
    nav.init({ part: "nav" }, cx);
    const at = (height) => {
      nav.render(cx).actions.on_size_change({ width: 72, height }, cx);
      let view = nav.render(cx);
      renderedElement(view, "nav-rail-header").actions.on_size_change({ width: 60, height: 370 }, cx);
      renderedElement(view, "nav-rail-rest").actions.on_size_change({ width: 60, height: 72 }, cx);
      view = nav.render(cx);
      return ["claude", "antigravity", "opencode"].map((id) => {
        const el = renderedElement(view, `sidebar-usage-${id}`);
        return el && renderedText(el).split("\n").filter(Boolean).join(" ");
      });
    };
    assert.deepEqual(at(1100), ["Claude 5h 93% wk 61% Fable 71%", "Antigravity 5h 89% wk 72% Cl/GPT 18%", "OpenCode 5h 55% wk 0%"]);
    assert.deepEqual(at(750), ["Claude wk 61%", "Antigravity Cl/GPT 18%", "OpenCode wk 0%"]);
    assert.deepEqual(at(600), [null, null, "OpenCode wk 0%"]);
  } finally {
    state.clear();
    calls.length = 0;
  }
});

test("a window that was reset since the last answer is unknown, never full", () => {
  const [claude] = usageCard({ claude: {
    five: { remaining: 4, resets_at: usageNowS - 60, read_at: usageNowS - 3600 },
    week: { remaining: null, resets_at: null, read_at: usageNowS - 3600 },
    read_at: usageNowS - 3600,
  } });
  assert.deepEqual(closedRows(claude), [["5h", "—", "unknown"], ["week", "—", "unknown"]]);
  assert.deepEqual(claude.limits.map(({ left, detail }) => [left, detail]), [
    ["unknown", "was reset, not asked since · read 1h ago"],
    ["unknown", "was reset, not asked since · read 1h ago"],
  ]);
});

test("every limit tells its own age", () => {
  const [claude] = usageCard({ claude: {
    five: limitOf(50, 60), week: limitOf(40, 90, { read_at: usageNowS - 5 * 3600 }), read_at: usageNowS,
  } });
  assert.deepEqual(claude.limits.map(({ detail }) => detail), ["back in 1h", "back in 1h 30m · read 5h ago"]);
});

test("a program that is cut off is used up whatever its percentages say", () => {
  const codex = (until) => usageCard({ codex: {
    five: limitOf(74, 130), week: limitOf(60, 4000), reached: { until }, read_at: usageNowS,
  } })[0];
  // No percentage explains it, so the card says so in a row of its own.
  assert.deepEqual(closedRows(codex(null)), [["5h", "74%", "ok"], ["week", "60%", "ok"], ["used up", "", "out"]]);
  assert.deepEqual([codex(null).line.label, codex(null).notice], ["used up", "Used up"]);
  assert.equal(describeUsage([codex(null)]), "Codex · 5h 74% · week 60% · used up");
  assert.equal(codex(usageNowS + 130 * 60).notice, "Used up, back in 2h 10m (14:10)");
  assert.equal(codex(usageNowS + 48 * 3600).notice, "Used up, back in 2d (Sun 12:00)");
  assert.equal(codex(usageNowS - 1).line.value, "60%");
  const [empty] = usageCard({ codex: {
    five: limitOf(74, 130), week: limitOf(0, 4000), reached: { until: null }, read_at: usageNowS,
  } });
  assert.deepEqual(closedRows(empty), [["5h", "74%", "ok"], ["week", "0%", "out"]]);
});

test("a sliver that is left does not read as used up", () => {
  const [claude] = usageCard({ claude: { five: limitOf(0.4, 60), read_at: usageNowS } });
  assert.deepEqual([claude.line.value, claude.line.tone, claude.limits[0].left], ["1%", "scarce", "1% left"]);
});

test("a program without numbers says why in a few words", () => {
  const [codex] = usageCard({ codex: { five: null, week: null, problem: "not signed in" } }, { codex: true });
  assert.deepEqual([closedRows(codex), codex.problem, codex.limits],
    [[["5h", "—", "unknown"], ["week", "—", "unknown"]], "Not signed in", []]);
  assert.equal(describeUsage([codex]), "Codex · 5h — · week — · Not signed in");
  assert.deepEqual(usageCard({ codex: null }, { codex: false }), []);
});

const machineQuota = (id, age, limits) => ({
  result: validateCollectorResult({ version: 1, limits: { [id]: { read_at: usageNowS - age, ...limits } } }),
});

test("sidebar Auto selects one newest usable machine while Agents keeps the newest reading", () => {
  const first = machineQuota("claude", 10, { week: limitOf(64, 10) });
  const unknown = machineQuota("claude", 1, { five: { remaining: null } });
  const older = machineQuota("claude", 20, { five: limitOf(15, 20) });
  for (const entries of [[first, unknown], [unknown, older, first], [first, older, unknown]]) {
    const [row] = buildUsageRows(entries, usageNow, {});
    assert.equal(row?.week, 64);
    assert.deepEqual(row.windows.map(w => w.key), ["week"]);
    assert.equal(buildUsageRows(entries, usageNow)[0].week, null);
  }
  const block = machineQuota("claude", 5, { reached: { until: usageNowS + 60 } });
  const [blocked] = buildUsageRows([first, block, unknown], usageNow, {});
  assert.ok(blocked.reached);
  assert.equal(blocked.windows, undefined);
  assert.equal(buildUsageRows([first, block, unknown], new Date(usageNow.getTime() + 60000), {})[0].week, 64);
});

test("sidebar fallback never revives expired or superseded windows", () => {
  const old = machineQuota("codex", 10, { five: limitOf(60, 10), week: limitOf(30, 0) });
  const reset = machineQuota("codex", 1, { five: limitOf(null, 10) });
  assert.deepEqual(buildUsageRows([old, reset], usageNow, {}), []);
  const distinct = machineQuota("codex", 2, { five: limitOf(25, 20) });
  assert.equal(buildUsageRows([reset, distinct], usageNow, {})[0].five, 25);
  assert.deepEqual(buildUsageRows([old], new Date(usageNow.getTime() + 600000), {}), []);
  const other = machineQuota("codex", 15, { five: limitOf(80, 10), week: limitOf(40, 100) });
  const [row] = buildUsageRows([other, reset], usageNow, {});
  assert.deepEqual([row.five, row.week], [null, 40]);
  assert.equal(other.result.limits.codex.five.remaining, 80);
});

test("sidebar OpenCode selects one API or log record without borrowing another machine's windows", () => {
  const api = machineQuota("opencode", 10, { week: limitOf(52, 10) });
  const expired = machineQuota("opencode", 1, { five: limitOf(0, 0, { status: "rate-limited" }) });
  const log = machineQuota("opencode", 5, { reached: { window: "monthly", resets_at: usageNowS + 60 } });
  assert.equal(buildUsageRows([api, expired], usageNow, {})[0]?.week, 52);
  assert.equal(buildUsageRows([api, expired], usageNow)[0].week, null);
  const [row] = buildUsageRows([api, expired, log], usageNow, {});
  assert.equal(row.reachedKey, "month");
  assert.equal(row.windows, undefined);
  const newer = machineQuota("opencode", 2, { five: limitOf(0, 5, { status: "rate-limited" }) });
  const [limited] = buildUsageRows([log, newer, expired], usageNow, {});
  assert.match(limited.limitNotice, /5h limit reached/);
  assert.equal(limited.reachedKey, undefined);
});

test("the freshest machine supplies the numbers of a program", () => {
  const entry = (remaining, at) => ({ result: { limits: { codex: { week: { ...limitOf(remaining, 60), read_at: at }, read_at: at } } } });
  const rows = buildUsageRows([entry(90, usageNowS - 600), entry(13, usageNowS), entry(50, usageNowS - 60)], usageNow);
  assert.equal(rows[0].week, 13);
});

test("a run that never comes back does not block the next one, and its late result does not count", () => {
  let now = 0;
  const runs = createRunGuard(70_000, () => now);
  const first = runs.start("local");
  assert.equal(runs.start("local"), null);
  now = 69_999;
  assert.equal(runs.start("local"), null);
  now = 70_000;
  const second = runs.start("local");
  assert.ok(second);
  assert.equal(runs.touch("local", first), false);
  runs.end("local", first);
  assert.equal(runs.start("local"), null, "the abandoned run does not end the new one");
  runs.end("local", second);
  assert.ok(runs.start("local"));
});

test("the collector asks again after a hanging run", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let tick;
  let count = 0;
  const cx = { timer: { every: (_ms, task) => { tick = task; } }, spawn: (job) => { job(); } };
  transport.exec = () => { count += 1; return new Promise(() => {}); };
  try {
    startCollector("nav", cx);
    t.mock.timers.setTime(1_060_000);
    tick(cx);
    assert.equal(count, 1);
    t.mock.timers.setTime(1_120_000);
    tick(cx);
    assert.equal(count, 2);
  } finally {
    transport.exec = null;
    state.clear();
  }
});

test("Usage shows the latest local measurement, never a polling or reset time", () => {
  const limits = {
    claude: { five: limitOf(50, 30, { read_at: usageNowS - 1 }), week: limitOf(40, 80, { read_at: usageNowS - 3600 }) },
    codex: { five: limitOf(23, 40, { read_at: usageNowS - 86400 }) },
    antigravity: { problem: "offline" },
    opencode: { five: { remaining: 75 }, read_at: usageNowS - 10 },
  };
  const rows = buildUsageRows([{ result: { limits } }], usageNow, { antigravity: "always" });
  const card = buildUsageCard(rows, usageNow);
  assert.deepEqual(card.map(item => item.measured), ["11:59:59", "2026-11-19 12:00:00", "—", "11:59:50"]);
  assert.match(card[0].limits[1].detail, /read 1h ago/);
  assert.equal(usageCard({ opencode: { reached: { window: "weekly", resets_at: usageNowS + 60 } } })[0].measured, "—");
});

test("late local files cannot undo a CLI block or redate repeated windows", () => {
  const previous = { limits: {
    codex: { cli_at: 20, read_at: 20, reached: { until: null }, week: { remaining: 50, read_at: 20 } },
    claude: { read_at: 20, five: { remaining: 40, read_at: 20, resets_at: 900 } },
  } };
  const fresh = { limits: {
    codex: { cli_at: 10, read_at: 30, week: { remaining: 90, read_at: 10 }, five: { remaining: 23, read_at: 30 } },
    claude: { read_at: 30, five: { remaining: 40, read_at: 30, resets_at: 900, snapshot: true } },
  } };
  const { limits } = keepNewerLimits(previous, fresh, { quick: true, nowS: 31 });
  assert.equal(limits.codex.week.remaining, 50);
  assert.equal(limits.codex.five.remaining, 23);
  assert.deepEqual(limits.codex.reached, { until: null });
  assert.equal(limits.claude.read_at, 20);
  assert.deepEqual(keepNewerLimits(previous, {}, { baseline: {} }).limits, previous.limits);
});

test("an expired Gemini snapshot yields to the original CLI measurement", () => {
  const entry = (at, remaining, snapshot) => ({ limits: { antigravity: {
    cli_at: 10, read_at: at, five: { read_at: at, remaining, snapshot, group: "Gemini" },
  } } });
  const latest = entry(50, 20, true);
  const cli = entry(10, 40, false);
  assert.deepEqual(keepNewerLimits(latest, cli, { nowS: 3649 }), latest);
  assert.deepEqual(keepNewerLimits(latest, cli, { nowS: 3650 }), cli);
});

test("local files refresh three providers between full runs and leave OpenCode alone", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const jobs = [], calls = [];
  let tick;
  const cx = { timer: { every: (ms, task) => { assert.equal(ms, 15000); tick = task; } }, spawn: job => jobs.push(job()) };
  transport.exec = async (_, args) => {
    const quick = args.at(-1) === "--local-limits";
    calls.push(quick);
    const at = usageNowS + (quick ? 10 : 0);
    const limits = { codex: { week: { ...limitOf(quick ? 38 : 50, 60), read_at: at }, read_at: at } };
    limits.claude = { week: limitOf(quick ? 61 : 64, 60, { read_at: at }), read_at: at };
    limits.antigravity = { five: limitOf(quick ? 40 : 72, 60, { read_at: at, group: "Gemini" }), read_at: at };
    if (!quick) limits.opencode = { week: limitOf(99, 60), read_at: usageNowS };
    return { code: 0, stdout: JSON.stringify({ version: 1, limits }) };
  };
  try {
    startCollector("nav", cx);
    await Promise.all(jobs);
    t.mock.timers.setTime(1_015_000);
    tick(cx);
    await Promise.all(jobs);
    assert.deepEqual(calls, [false, true]);
    assert.equal(collectedEntry().result.limits.codex.week.remaining, 38);
    assert.equal(collectedEntry().result.limits.claude.week.remaining, 61);
    assert.equal(collectedEntry().result.limits.antigravity.five.remaining, 40);
    assert.equal(collectedEntry().result.limits.opencode.week.remaining, 99);
    t.mock.timers.setTime(1_060_000);
    tick(cx);
    await Promise.all(jobs);
    assert.deepEqual(calls, [false, true, false]);
    assert.equal(collectedEntry().result.limits.codex.week.remaining, 38);
  } finally {
    transport.exec = null;
    state.clear();
  }
});

test("Refresh asks for the limits only and keeps the rest of the snapshot", async () => {
  const argvs = [];
  const old = { version: 1, system: { hostname: "example" }, limits: { codex: { week: limitOf(50, 60), read_at: usageNowS } } };
  const fresh = { version: 1, installed: { codex: true }, limits: { codex: { week: { ...limitOf(13, 60), read_at: usageNowS + 9 }, read_at: usageNowS + 9 } } };
  state.set(COLLECT_KEY, { schema: 1, machines: { local: { result: old, at: 7, error: null } } });
  transport.exec = async (_command, argv) => { argvs.push(argv); return { code: 0, stdout: JSON.stringify(fresh) }; };
  try {
    const asking = refreshLimits();
    assert.equal(askingLimits(), true);
    await refreshLimits();
    await asking;
    assert.equal(askingLimits(), false);
    assert.equal(argvs.length, 1);
    assert.equal(argvs[0].at(-1), "--limits");
    const entry = collectedEntry();
    assert.equal(entry.at, 7);
    assert.equal(entry.result.system.hostname, "example");
    assert.equal(entry.result.limits.codex.week.remaining, 13);
    assert.equal(keepNewerLimits(entry.result, old).limits.codex.week.remaining, 13);
    setDemo(true);
    await refreshLimits();
    assert.equal(argvs.length, 1);
  } finally {
    transport.exec = null;
    state.clear();
  }
});

test("the catalog's health check never starts agy on Windows", async () => {
  const commands = [];
  transport.exec = async (command, argv) => { commands.push([command, argv.at(-1)]); return { code: 0, stdout: "1.6.2\n" }; };
  try {
    const owner = new HerdrControl();
    const jobs = [];
    const cx = { notify() {}, spawn: (job) => jobs.push(job(cx)) };
    owner.runAgentHealthChecks([{ id: "a", cmd: "agy" }, { id: "b", cmd: "codex" }], cx);
    await Promise.all(jobs);
    assert.equal(commands.some(([command]) => /agy/.test(command)), false);
    assert.ok(commands.some(([, last]) => last === "--agy-version"));
    assert.equal(owner.healthChecks.a.version, "1.6.2");
  } finally {
    transport.exec = null;
    state.clear();
  }
});

test("the OpenCode log signal appears without tokens, takes priority, and expires", () => {
  const now = new Date(2026, 10, 20, 12);
  const reset = new Date(2026, 10, 24, 12);
  const result = validateCollectorResult({
    limits: {
      codex: { five: { remaining: 0 } },
      opencode: {
        reached: { window: "monthly", resets_at: reset.getTime() / 1000 },
        source: "log",
        url: "private",
      },
    },
  });
  assert.deepEqual(result.limits.opencode, {
    reached: { window: "monthly", resets_at: reset.getTime() / 1000 }, source: "log",
  });
  assert.equal(validateCollectorResult({
    ports: [], limits: { opencode: { reached: { window: "private", resets_at: 1 }, source: "log" } },
  }).limits, undefined);
  const rows = buildUsageRows([{ result }], now);
  assert.equal(rows[1].limitNotice, "monthly limit reached · resets Nov 24");
  assert.equal(rows[1].tokens, "—");
  assert.deepEqual([buildUsageCard(rows, now)[1].line.label, buildUsageCard(rows, now)[1].line.value], ["month", "0%"]);
  assert.deepEqual(buildUsageRows([{ result }], reset).map((row) => row.id), ["codex"]);
});

test("OpenCode API windows use remaining percentages, 5h/week/month labels and reset countdowns", () => {
  const now = new Date("2026-11-27T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const raw = {
    limits: {
      opencode: {
        five: { remaining: 99, resets_at: nowS + 3 * 3600, window_minutes: 300, status: "ok" },
        week: { remaining: 87, resets_at: nowS + 3 * 86400, window_minutes: 10080, status: "ok" },
        month: { remaining: 94, resets_at: nowS + 27 * 86400, window_minutes: 43200, status: "ok" },
        source: "api", read_at: nowS,
      },
    },
    usage: { days: [{
      date: "2026-11-27", provider: "opencode", model: "deepseek-v4.1-flash", input: 1_000_000,
    }] },
  };
  const clean = validateCollectorResult(raw);
  assert.deepEqual(clean.limits.opencode, raw.limits.opencode);
  const row = buildUsageRows([{ result: clean }], now).find((item) => item.id === "opencode");
  assert.equal(row.five, 99);
  assert.equal(row.week, 87);
  assert.equal(row.countdown, "3h");
  assert.equal(row.limitNotice, undefined);
  assert.deepEqual(
    row.windows.map(({ label, remaining, countdown, status }) => [label, remaining, countdown, status]),
    [["5h", 99, "3h", "ok"], ["week", 87, "3d", "ok"], ["month", 94, "27d", "ok"]],
  );
  assert.ok(row.goSpend);
});

test("a rate-limited OpenCode window takes priority over a log signal and other rows", () => {
  const now = new Date("2026-11-27T12:00:00Z");
  const nowS = now.getTime() / 1000;
  const result = validateCollectorResult({
    limits: {
      claude: { five: { remaining: 80, resets_at: nowS + 3600 }, read_at: nowS },
      opencode: {
        five: { remaining: 0, resets_at: nowS + 2 * 3600, window_minutes: 300, status: "rate-limited" },
        week: { remaining: 40, resets_at: nowS + 2 * 86400, window_minutes: 10080, status: "ok" },
        month: { remaining: 90, resets_at: nowS + 20 * 86400, window_minutes: 43200, status: "ok" },
        reached: { window: "monthly", resets_at: nowS + 5 * 86400 },
        source: "api", read_at: nowS,
      },
    },
  });
  const rows = buildUsageRows([{ result }], now);
  const opencode = rows.find((row) => row.id === "opencode");
  assert.equal(opencode.limitNotice, "5h limit reached · resets in 2h");
  assert.equal(opencode.five, 0);
  assert.equal(tightestProgram(buildUsageCard(rows, now)).id, "opencode");

  // Bad types and unknown statuses are dropped, not rendered.
  assert.equal(validateCollectorResult({ ports: [], limits: { opencode: {
    five: { remaining: "0", resets_at: nowS, window_minutes: 300, status: "rate-limited" },
  } } }).limits, undefined);
  assert.equal(validateCollectorResult({ ports: [], limits: { opencode: {
    five: { remaining: 0, resets_at: nowS, window_minutes: 300, status: "limited" },
  } } }).limits.opencode.five.status, undefined);
});

test("an OpenCode row without live windows falls back to the spend estimate", () => {
  const now = new Date("2026-11-27T12:00:00Z");
  const result = validateCollectorResult({
    installed: { opencode: true },
    usage: { days: [{
      date: "2026-11-27", provider: "opencode", model: "deepseek-v4.1-flash", input: 1_000_000,
    }] },
  });
  const row = buildUsageRows([{ result }], now).find((item) => item.id === "opencode");
  assert.equal(row.windows, undefined);
  assert.equal(row.five, null);
  assert.equal(row.week, null);
  assert.equal(row.limitNotice, undefined);
  assert.equal(row.goSpend.label, "~$0.09 / $80 this period (est.)");
  assert.equal(buildUsageCard([row], now)[0].today, "1M tok today · ~$0.09 / $80 this period (est.)");
});

test("the Usage card renders live OpenCode windows and keeps the estimate in the sheet", () => {
  const now = new Date();
  const nowS = now.getTime() / 1000;
  const result = validateCollectorResult({
    version: 1,
    generated_at: now.toISOString(),
    installed: { claude: false, opencode: true, codex: false, agy: false, pi: false, gemini: false },
    limits: { opencode: {
      five: { remaining: 99, resets_at: nowS + 3600, window_minutes: 300, status: "ok" },
      week: { remaining: 87, resets_at: nowS + 2 * 86400, window_minutes: 10080, status: "ok" },
      month: { remaining: 94, resets_at: nowS + 20 * 86400, window_minutes: 43200, status: "ok" },
      source: "api", read_at: nowS,
    } },
    usage: { days: [{
      date: localIsoDate(now), provider: "opencode", model: "deepseek-v4.1-flash", input: 1_000_000,
    }] },
  });
  state.set("test.layout", controlLayout);
  state.set(COLLECT_KEY, { schema: 1, machines: { local: { result, at: now.getTime(), error: null } } });
  setDemo(false);
  const cx = { spawn() {}, notify() {}, timer: { every() {} } };
  try {
    const nav = new HerdrControl();
    nav.init({ part: "nav" }, cx);
    let view = nav.render(cx);
    view.actions.on_size_change({ width: 1200, height: 1000 }, cx);
    view = nav.render(cx);
    assert.match(renderedText(renderedElement(view, "sidebar-usage-opencode")), /87%/);
    const text = renderedText(renderedElement(view, "usage-program-opencode"));
    assert.match(text, /5 hours\n.*\n99% left/);
    assert.match(text, /Week\n.*\n87% left/);
    assert.match(text, /Month\n.*\n94% left/);
  } finally {
    state.clear();
    setDemo(false);
  }
});

test("the OpenCode Go period starts on the previous day-24 boundary in local time", () => {
  assert.equal(localIsoDate(opencodeGoPeriodStart(new Date(2026, 10, 23, 12), 24)), "2026-10-24");
  assert.equal(localIsoDate(opencodeGoPeriodStart(new Date(2026, 10, 24, 0, 1), 24)), "2026-11-24");
  assert.equal(localIsoDate(opencodeGoPeriodStart(new Date(2027, 0, 5, 12), 24)), "2026-12-24");
});

test("the Go spend estimate prices OpenCode rows in the period at 0.6 x list price", () => {
  const now = new Date(2026, 10, 26, 12);
  const today = localIsoDate(now);
  const beforePeriod = localIsoDate(new Date(2026, 10, 23));
  const entries = [{ result: { usage: { days: [
    { date: today, provider: "opencode", model: "deepseek-v4.1-flash", input: 1_000_000, output: 1_000_000, cache_read: 1_000_000 },
    { date: beforePeriod, provider: "opencode", model: "deepseek-v4.1-flash", input: 100_000_000 },
    { date: today, provider: "claude", model: "claude-sonnet-4-6", input: 100_000_000 },
  ] } } }];
  assert.equal(findPriceRule("deepseek-v4.1-flash").input, 0.15);
  assert.equal(estimateRowUsd({ model: "mystery-model", input: 1_000_000 }), null);
  const spend = estimateOpenCodeGoSpend(entries, now);
  assert.equal(spend.periodStart, "2026-11-24");
  assert.equal(spend.partial, false);
  assert.equal(spend.capUsd, 80);
  assert.ok(Math.abs(spend.usd - 0.4518) < 1e-9);
  assert.equal(spend.label, "~$0.45 / $80 this period (est.)");
  const row = buildUsageRows(entries, now).find((item) => item.id === "opencode");
  assert.equal(row.goSpend.label, spend.label);
});

test("the Go spend estimate is marked partial when the period predates the usage window or a price is missing", () => {
  const now = new Date(2026, 10, 26, 12);
  const today = localIsoDate(now);
  const priced = { result: { usage: { days: [
    { date: today, provider: "opencode", model: "deepseek-v4.1-flash", input: 1_000_000, output: 1_000_000, cache_read: 1_000_000 },
  ] } } };
  const shallow = estimateOpenCodeGoSpend([priced], now, { windowDays: 1 });
  assert.equal(shallow.partial, true);
  assert.equal(shallow.label, "≥~$0.45 / $80 this period (est.)");

  const unlisted = estimateOpenCodeGoSpend([{ result: { usage: { days: [
    { date: today, provider: "opencode", model: "unlisted-model", input: 1000 },
  ] } } }], now);
  assert.equal(unlisted.partial, true);
  assert.equal(unlisted.label, "≥~$0.00 / $80 this period (est.)");

  assert.equal(estimateOpenCodeGoSpend([{ result: {} }], now), null);
});

test("Funnel ports annotate structured Serve routes and work without a matching route", () => {
  const result = validateCollectorResult({
    tailscale: {
      funnel_ports: [443, 8443, 70000, "8080"],
      serve: [
        { port: 443, proto: "https", target: "backend:8080" },
        { port: 8000, proto: "tcp", target: "[::1]:8081" },
      ],
    },
    ports: [
      { port: 8080, access: "public" },
      { port: 8081, access: "tailnet" },
      { port: 8443, access: "tailnet" },
    ],
  });
  assert.deepEqual(result.tailscale.funnel_ports, [443, 8443]);
  const localEntry = { machine: null, result };
  assert.equal(buildShellSummary({ collectEntries: [localEntry], localEntry }).funnelPort, 443);
  const rows = summarizePorts(result.ports, tailscaleRoutes(result.tailscale));
  assert.equal(rows.find((row) => row.port === 8080).funnelPort, 443);
  assert.equal(rows.find((row) => row.port === 8081).servePort, 8000);
  assert.equal(rows.find((row) => row.port === 8443).funnelDirectPort, 8443);
  assert.equal(tailscaleRoutes({ funnel_ports: [], serve: [{ port: 443, funnel: true }] })[0].funnel, false);
});

test("usage rows ignore older Antigravity hour-only data and providers with no data", () => {
  const now = new Date(2026, 10, 20);
  assert.deepEqual(buildUsageRows([{ result: {
    usage: { days: [{ date: "2026-11-20", provider: "antigravity", active_s: 3600, estimated: true }] },
    limits: { claude: null, codex: {}, antigravity: null },
  } }], now), []);
});

test("drops duplicate background antigravity live row matching live Herdr agent", () => {
  const machinesList = [{ name: null, layout: "ready" }];
  const spacesList = [
    {
      id: "sp1",
      name: "~",
      machine: null,
      folder: "C:\\Users\\alex",
    },
    {
      id: "sp2",
      name: "demo",
      machine: null,
      folder: "C:\\Users\\alex\\projects\\demo",
    },
  ];
  const agentsList = [
    {
      address: "t27",
      app: "antigravity",
      program: { key: "antigravity", name: "Antigravity" },
      space: "sp2",
      space_name: "demo",
      tab: "tb1",
      pane: "p2",
      status: "working",
      title: "t27",
    },
  ];
  const terminalsList = [
    { address: "t22", cwd: "C:\\Users\\alex", state: "live" },
    {
      address: "t27",
      cwd: "C:\\Users\\alex\\projects\\demo",
      state: "live",
    },
  ];
  const panesList = [
    {
      pane: "p1",
      terminal: "t22",
      cwd: "C:\\Users\\alex",
    },
    {
      pane: "p2",
      terminal: "t27",
      cwd: "C:\\Users\\alex\\projects\\demo",
    },
  ];
  const localEntry = {
    machine: null,
    result: {
      system: { hostname: "WORKSTATION" },
      tailscale: { self: { name: "workstation" }, peers: [], serve: [] },
      ports: [],
      live: [
        {
          provider: "antigravity",
          since: "2025-01-15T21:54:53+01:00",
          folder: "C:\\Users\\alex\\projects\\demo",
        },
      ],
    },
  };
  const collectEntries = [localEntry];

  assert.equal(machineFromAddress("t27"), null);

  const bgLive = dedupeBackgroundLive({
    collectEntries,
    agentsList,
    spacesList,
    terminalsList,
    panesList,
  });
  assert.deepEqual(bgLive, []);

  const summary = buildShellSummary({
    machinesList,
    spacesList,
    agentsList,
    terminalsList,
    panesList,
    collectEntries,
    localEntry,
  });
  assert.equal(summary.agentsCount, 1);
});

test("keeps genuinely external background antigravity row when a second folder is active", () => {
  const collectEntries = [
    {
      machine: null,
      result: {
        live: [
          {
            provider: "antigravity",
            since: "2025-01-15T21:54:53+01:00",
            folder: "C:\\Users\\alex\\projects\\demo",
          },
          {
            provider: "antigravity",
            since: "2025-01-15T21:50:00+01:00",
            folder: "C:\\Users\\alex\\projects\\other-demo",
          },
        ],
      },
    },
  ];
  const agentsList = [
    {
      address: "t27",
      app: "antigravity",
      program: { key: "antigravity", name: "Antigravity" },
      space: "sp1",
      pane: "p1",
      status: "working",
    },
  ];
  const spacesList = [
    {
      id: "sp1",
      machine: null,
      folder: "C:\\Users\\alex\\projects\\demo",
    },
  ];

  const bgLive = dedupeBackgroundLive({
    collectEntries,
    agentsList,
    spacesList,
    terminalsList: [],
    panesList: [],
  });
  assert.equal(bgLive.length, 1);
  assert.equal(bgLive[0].item.folder, "C:\\Users\\alex\\projects\\other-demo");
});

test("dedupes remote machine antigravity agent against matching remote collector entry", () => {
  const collectEntries = [
    {
      machine: "laptop",
      result: {
        live: [
          {
            provider: "antigravity",
            since: "2025-01-15T21:54:53+01:00",
            folder: "/home/alex/projects/demo",
          },
        ],
      },
    },
  ];
  const agentsList = [
    {
      address: "laptop/t3",
      app: "agy",
      program: { key: "antigravity", name: "Antigravity" },
      space: "laptop/sp1",
      pane: "laptop/p1",
      status: "working",
    },
  ];
  const panesList = [
    { pane: "laptop/p1", terminal: "laptop/t3", cwd: "/home/alex/projects/demo" },
  ];

  const bgLive = dedupeBackgroundLive({
    collectEntries,
    agentsList,
    spacesList: [],
    terminalsList: [],
    panesList,
  });
  assert.deepEqual(bgLive, []);
});

test("parseSsOutput parses build-server sample lines, IPv6 [::]:22, process names, and classifies scopes", () => {
  const sample = [
    "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
    "LISTEN 0      1000   10.255.255.254:53    0.0.0.0:*",
    "LISTEN 0      4096        127.0.0.1:2223  0.0.0.0:*",
    "LISTEN 0      4096        127.0.0.1:18081 0.0.0.0:*",
    "LISTEN 0      4096        127.0.0.1:18082 0.0.0.0:*",
    'LISTEN 0      128              [::]:22       [::]:*    users:(("sshd",pid=412,fd=3))',
    "LISTEN 0      128             [::1]:8080     [::]:*",
    "LISTEN 0      128           0.0.0.0:80    0.0.0.0:*",
  ].join("\n");

  const parsed = parseSsOutput(sample);
  assert.equal(parsed.length, 7);

  const p22 = parsed.find((r) => r.port === 22);
  assert.deepEqual(p22, {
    addr: "::",
    port: 22,
    process: "sshd",
    hasProcess: true,
    pid: 412,
    bindScope: "all",
    bindLabel: "all interfaces",
    access: "all_interfaces",
  });
  assert.equal(formatAddrPort(p22.addr, p22.port), "[::]:22");

  const p53 = parsed.find((r) => r.port === 53);
  assert.equal(p53.addr, "10.255.255.254");
  assert.equal(p53.bindScope, "specific");
  assert.equal(p53.bindLabel, "specific interface");
  assert.equal(p53.process, "—");
  assert.equal(p53.hasProcess, false);

  const p80 = parsed.find((r) => r.port === 80);
  assert.equal(p80.bindScope, "all");
  assert.equal(p80.bindLabel, "all interfaces");

  const p2223 = parsed.find((r) => r.port === 2223);
  assert.equal(p2223.addr, "127.0.0.1");
  assert.equal(p2223.bindScope, "local");
  assert.equal(p2223.bindLabel, "this machine only");

  const p8080 = parsed.find((r) => r.port === 8080);
  assert.equal(p8080.addr, "::1");
  assert.equal(p8080.bindScope, "local");
  assert.equal(p8080.bindLabel, "this machine only");
});

test("parseSsOutput skips malformed lines and handles empty input", () => {
  assert.deepEqual(parseSsOutput(""), []);
  assert.deepEqual(parseSsOutput(null), []);
  assert.deepEqual(parseSsOutput("   \n  \n"), []);

  const malformed = [
    "ESTAB  0 0 127.0.0.1:22 127.0.0.1:50000",
    "LISTEN 0 128",
    "LISTEN 0 128 nocolon 0.0.0.0:*",
    "LISTEN 0 128 :8080 0.0.0.0:*",
    "LISTEN 0 128 127.0.0.1:notaport 0.0.0.0:*",
    "LISTEN 0 128 127.0.0.1:99999 0.0.0.0:*",
    "garbage line here",
    "LISTEN 0 4096 127.0.0.1:18081 0.0.0.0:*",
  ].join("\n");

  const parsed = parseSsOutput(malformed);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].port, 18081);
});

test("docker parsers handle build-server containers, no-ports container, malformed lines, and empty output", () => {
  assert.deepEqual(parseDockerPsOutput(""), []);
  assert.deepEqual(parseDockerStatsOutput(null), []);

  const psText = [
    '{"ID":"000000000001","Image":"nginx:alpine","Names":"demo-prod","Ports":"127.0.0.1:18082->80/tcp","State":"running","Status":"Up 4 minutes"}',
    '{"ID":"000000000002","Image":"nginx:alpine","Names":"demo-test","Ports":"127.0.0.1:18081->80/tcp","State":"running","Status":"Up 4 minutes"}',
    '{"ID":"aa1122334455","Image":"busybox:latest","Names":"worker-noports","Ports":"","State":"running","Status":"Up 1 minute"}',
    "{not valid json",
    '{"unrelated":"object"}',
  ].join("\n");

  const statsText = [
    '{"ID":"000000000001","Name":"demo-prod","CPUPerc":"0.12%","MemUsage":"4.652MiB / 64MiB","MemPerc":"7.27%"}',
    '{"ID":"000000000002","Name":"demo-test","CPUPerc":"0.05%","MemUsage":"4.711MiB / 64MiB","MemPerc":"7.36%"}',
    "not json",
  ].join("\n");

  const ps = parseDockerPsOutput(psText);
  assert.equal(ps.length, 3);
  const stats = parseDockerStatsOutput(statsText);
  assert.equal(stats.length, 2);

  const merged = mergeDockerContainers(ps, stats);
  assert.equal(merged.length, 3);

  const prod = merged.find((c) => c.name === "demo-prod");
  assert.equal(prod.image, "nginx:alpine");
  assert.equal(prod.cpuPerc, "0.12%");
  assert.equal(prod.memUsed, "4.652MiB");
  assert.equal(prod.memLimit, "64MiB");
  assert.equal(prod.publishedPorts.length, 1);
  assert.equal(prod.publishedPorts[0].hostAddr, "127.0.0.1");
  assert.equal(prod.publishedPorts[0].hostPort, "18082");

  const noPorts = merged.find((c) => c.name === "worker-noports");
  assert.equal(noPorts.portsRaw, "");
  assert.deepEqual(noPorts.publishedPorts, []);
  assert.equal(noPorts.cpuPerc, "—");
  assert.equal(noPorts.memUsage, "—");
});

test("parseRemoteMachineEntry reports a Docker read error when docker fails without failing ports", () => {
  const res = parseRemoteMachineEntry({
    ss: "LISTEN 0 4096 127.0.0.1:2223 0.0.0.0:*",
    ss_rc: 0,
    docker_ps: "permission denied while trying to connect to the Docker daemon socket",
    docker_ps_rc: 1,
    docker_stats: "",
    docker_stats_rc: 1,
    error: null,
  });

  assert.equal(res.ok, true);
  assert.equal(res.ports.length, 1);
  assert.equal(res.ports[0].port, 2223);
  assert.equal(res.dockerError, "Could not read Docker");
  assert.deepEqual(res.containers, []);
});

test("buildMachineModels keeps remote build-server distinct from local workstation sharing same host and attaches containers + port classification", () => {
  const machinesList = [
    { name: null, host: "workstation", layout: "ready" },
    { name: "build-server", host: "workstation", layout: "ready" },
  ];

  const localEntry = {
    machine: null,
    at: 1700000000000,
    result: {
      system: { hostname: "WORKSTATION", os: "Microsoft Windows 11 Pro" },
      tailscale: {
        tailnet: "example-tailnet.ts.net",
        self: { name: "workstation", ip: "100.64.0.10", os: "windows" },
        peers: [],
        serve: [{ port: 8443, target: "http://127.0.0.1:8080", funnel: true }],
      },
      ports: [
        { port: 6463, addr: "127.0.0.1", pid: 100, process: "Discord", access: "local" },
        { port: 2222, addr: "0.0.0.0", pid: 200, process: "sshd", access: "tailnet" },
        { port: 443, addr: "100.64.0.10", pid: 300, process: "tailscaled", access: "tailnet" },
        { port: 8080, addr: "127.0.0.1", pid: 400, process: "herdr", access: "public" },
      ],
      remote: {
        "build-server": {
          ss: [
            "LISTEN 0 1000 10.255.255.254:53 0.0.0.0:*",
            "LISTEN 0 4096 127.0.0.1:2223 0.0.0.0:*",
            "LISTEN 0 4096 127.0.0.1:18081 0.0.0.0:*",
            "LISTEN 0 4096 127.0.0.1:18082 0.0.0.0:*",
            "LISTEN 0 4096 127.0.0.1:37189 0.0.0.0:*",
          ].join("\n"),
          ss_rc: 0,
          docker_ps: [
            '{"ID":"000000000001","Image":"nginx:alpine","Names":"demo-prod","Ports":"127.0.0.1:18082->80/tcp","State":"running","Status":"Up 4 minutes"}',
            '{"ID":"000000000002","Image":"nginx:alpine","Names":"demo-test","Ports":"127.0.0.1:18081->80/tcp","State":"running","Status":"Up 4 minutes"}',
          ].join("\n"),
          docker_ps_rc: 0,
          docker_stats: [
            '{"ID":"000000000001","Name":"demo-prod","CPUPerc":"0.00%","MemUsage":"4.5MiB / 64MiB","MemPerc":"7.03%"}',
            '{"ID":"000000000002","Name":"demo-test","CPUPerc":"0.00%","MemUsage":"4.5MiB / 64MiB","MemPerc":"7.06%"}',
          ].join("\n"),
          docker_stats_rc: 0,
          error: null,
        },
      },
    },
  };

  const buildServerEntry = {
    machine: "build-server",
    at: 1700000001000,
    result: {
      system: { hostname: "workstation", os: "Ubuntu 24.04.5 LTS" },
      tailscale: null,
      ports: [
        { port: 2223, addr: "127.0.0.1", pid: 0, process: "", access: "local" },
        { port: 18081, addr: "127.0.0.1", pid: 0, process: "", access: "local" },
        { port: 18082, addr: "127.0.0.1", pid: 0, process: "", access: "local" },
        { port: 37189, addr: "127.0.0.1", pid: 0, process: "", access: "local" },
      ],
      remote: null,
    },
  };

  const { models } = buildMachineModels({
    machinesList,
    agentsList: [],
    spacesList: [],
    collectEntries: [localEntry, buildServerEntry],
    localEntry,
    limitsMap: {},
  });

  assert.equal(models.length, 2);

  const localModel = models.find((m) => m.key === "local");
  const buildServer = models.find((m) => m.key === "build-server");

  assert.ok(localModel);
  assert.ok(buildServer);

  assert.equal(localModel.isLocal, true);
  assert.equal(localModel.remote, null);

  assert.equal(buildServer.isLocal, false);
  assert.equal(buildServer.isHerdrMachine, true);
  assert.equal(buildServer.herdrName, "build-server");
  assert.equal(buildServer.system?.os, "Ubuntu 24.04.5 LTS");

  assert.ok(buildServer.remote);
  assert.equal(buildServer.remote.ok, true);
  assert.deepEqual(
    buildServer.remote.containers.map((c) => c.name),
    ["demo-prod", "demo-test"],
  );
  assert.equal(Boolean(buildServer.remote || (!buildServer.isLocal && buildServer.isHerdrMachine)), true);

  // Machine card ports use the same address + bindLabel classification as the Ports screen.
  const p2223 = buildServer.ports.find((p) => p.port === 2223);
  assert.equal(p2223.addr, "127.0.0.1");
  assert.equal(p2223.bindScope, "local");
  assert.equal(p2223.bindLabel, "this machine only");

  const local2222 = localModel.ports.find((p) => p.port === 2222);
  assert.equal(local2222.addr, "0.0.0.0");
  assert.equal(local2222.bindScope, "all");
  assert.equal(local2222.bindLabel, "all interfaces");

  const local443 = localModel.ports.find((p) => p.port === 443);
  assert.equal(local443.addr, "100.64.0.10");
  assert.equal(local443.bindLabel, null);

  const local8080 = localModel.ports.find((p) => p.port === 8080);
  assert.equal(local8080.addr, "127.0.0.1");
  assert.equal(local8080.access, "public");
  assert.equal(local8080.bindLabel, null);
  assert.equal(local8080.funnelPort, 8443);
});

test("summarizePorts matches Ports classification for all-interfaces, loopback, tailnet, and public ports", () => {
  const rows = summarizePorts(
    [
      { port: 2223, addr: "127.0.0.1", pid: 1, process: "sshd", access: "local" },
      { port: 80, addr: "0.0.0.0", pid: 2, process: "nginx", access: "tailnet" },
      { port: 8443, addr: "100.64.0.10", pid: 3, process: "tailscaled", access: "tailnet" },
      { port: 8080, addr: "127.0.0.1", pid: 4, process: "web", access: "public" },
    ],
    [{ port: 8443, target: "http://127.0.0.1:8080", funnel: true }],
  );

  assert.equal(rows.length, 4);
  assert.equal(rows.find((r) => r.port === 2223).bindLabel, "this machine only");
  assert.equal(rows.find((r) => r.port === 80).bindLabel, "all interfaces");
  assert.equal(rows.find((r) => r.port === 8443).bindLabel, null);
  assert.equal(rows.find((r) => r.port === 8080).bindLabel, null);
  assert.equal(rows.find((r) => r.port === 8080).funnelPort, 8443);
});

test("parseDockerNetIo handles SI/IEC units, zero, whitespace, missing, and malformed inputs", () => {
  assert.deepEqual(parseDockerNetIo("1.2kB / 648B"), {
    ok: true,
    rx: "1.2kB",
    tx: "648B",
    rxBytes: 1200,
    txBytes: 648,
    summary: "↓ 1.2kB · ↑ 648B",
  });

  assert.deepEqual(parseDockerNetIo("807B / 1.68kB"), {
    ok: true,
    rx: "807B",
    tx: "1.68kB",
    rxBytes: 807,
    txBytes: 1680,
    summary: "↓ 807B · ↑ 1.68kB",
  });

  assert.deepEqual(parseDockerNetIo("0B / 0B"), {
    ok: true,
    rx: "0B",
    tx: "0B",
    rxBytes: 0,
    txBytes: 0,
    summary: "↓ 0B · ↑ 0B",
  });

  const iec = parseDockerNetIo("12.5MiB / 4kiB");
  assert.equal(iec.ok, true);
  assert.equal(iec.rx, "12.5MiB");
  assert.equal(iec.tx, "4kiB");
  assert.equal(iec.rxBytes, Math.round(12.5 * 1024 * 1024));
  assert.equal(iec.txBytes, 4 * 1024);

  const gb = parseDockerNetIo("2.5GB / 1.5GiB");
  assert.equal(gb.ok, true);
  assert.equal(gb.rx, "2.5GB");
  assert.equal(gb.tx, "1.5GiB");
  assert.equal(gb.rxBytes, 2_500_000_000);
  assert.equal(gb.txBytes, Math.round(1.5 * 1024 ** 3));

  const mb = parseDockerNetIo(" 340 MB / 12.4 kB ");
  assert.equal(mb.ok, true);
  assert.equal(mb.rx, "340MB");
  assert.equal(mb.tx, "12.4kB");

  for (const bad of [
    null,
    undefined,
    "",
    "   ",
    42,
    "—",
    "N/A",
    "-- / --",
    "1.2kB",
    "1.2kB / ",
    " / 648B",
    "1.2kB / 648B / 10B",
    "-5B / 10B",
    "1.2XB / 10B",
    "abc / def",
  ]) {
    const res = parseDockerNetIo(bad);
    assert.deepEqual(res, {
      ok: false,
      rx: "—",
      tx: "—",
      rxBytes: null,
      txBytes: null,
      summary: "—",
    });
  }
});

test("parseDockerStatsOutput and mergeDockerContainers propagate NetIO", () => {
  const ps = parseDockerPsOutput(
    [
      '{"ID":"000000000001","Image":"nginx:alpine","Names":"demo-prod","Ports":"127.0.0.1:18082->80/tcp","State":"running","Status":"Up 35 minutes"}',
      '{"ID":"000000000002","Image":"nginx:alpine","Names":"demo-test","Ports":"127.0.0.1:18081->80/tcp","State":"running","Status":"Up 35 minutes"}',
    ].join("\n"),
  );
  const stats = parseDockerStatsOutput(
    [
      '{"ID":"000000000001","Name":"demo-prod","CPUPerc":"0.00%","MemUsage":"4.535MiB / 64MiB","MemPerc":"7.09%","NetIO":"807B / 1.68kB"}',
      '{"ID":"000000000002","Name":"demo-test","CPUPerc":"0.00%","MemUsage":"4.52MiB / 64MiB","MemPerc":"7.06%","NetIO":"bad-netio"}',
    ].join("\n"),
  );

  const merged = mergeDockerContainers(ps, stats);
  const prod = merged.find((c) => c.name === "demo-prod");
  assert.equal(prod.hasNetIo, true);
  assert.equal(prod.netRx, "807B");
  assert.equal(prod.netTx, "1.68kB");
  assert.equal(prod.netSummary, "↓ 807B · ↑ 1.68kB");

  const testC = merged.find((c) => c.name === "demo-test");
  assert.equal(testC.hasNetIo, false);
  assert.equal(testC.netRx, "—");
  assert.equal(testC.netTx, "—");
  assert.equal(testC.netSummary, "—");
});

test("Docker joins exact IDs, names and shortened IDs in the original priority order", () => {
  const ps = [
    { id: "abc", name: "old-name" }, { id: "abc123", name: "old-name" },
    { id: "abc12345", name: "matching-name" }, { id: "abc123456", name: "old-name" },
  ];
  const stats = [
    { id: "abc123", cpuPerc: "1%" },
    { containerId: "abc123456789", cpuPerc: "2%" },
    { name: "matching-name", cpuPerc: "3%" },
  ];
  assert.deepEqual(Object.fromEntries(mergeDockerContainers(ps, stats).map((row) => [row.id, row.cpuPerc])), {
    abc: "1%", abc123: "1%", abc12345: "3%", abc123456: "1%",
  });
  assert.equal(mergeDockerContainers([ps[3]], [stats[1]])[0].cpuPerc, "2%");
});

test("container names start alphanumeric and Docker logs separates the name from options", () => {
  for (const valid of ["demo-prod", "demo_test.1", "worker.01-alpha", "A1_b.2-c"]) {
    assert.equal(isValidDockerContainerName(valid), true);
    const spec = buildDockerLogsTabSpec(valid);
    assert.deepEqual(spec, {
      ok: true,
      error: null,
      tabName: `log · ${valid}`,
      argv: ["docker", "logs", "-f", "--tail", "200", "--", valid],
    });
  }

  for (const invalid of [
    "",
    "   ",
    null,
    undefined,
    ".",
    "..",
    "-option",
    "_worker",
    ".worker",
    "worker\n",
    "x".repeat(256),
    "demo prod",
    "demo;rm -rf /",
    "demo$(whoami)",
    "demo$HOME",
    "demo'quote",
    'demo"quote',
    "demo`id`",
    "demo/prod",
    "demo\nprod",
    "demo|cat",
    "demo&id",
  ]) {
    assert.equal(isValidDockerContainerName(invalid), false);
    const spec = buildDockerLogsTabSpec(invalid);
    assert.equal(spec.ok, false);
    assert.equal(spec.tabName, null);
    assert.equal(spec.argv, null);
    assert.ok(spec.error);
  }
});

test("buildMachineModels folds a Tailscale peer into the Herdr machine named by SSH alias", () => {
  const winSelf = { name: "workstation-01", ip: "100.64.0.10", os: "windows" };
  const localEntry = {
    machine: null,
    at: 1700000000000,
    result: {
      system: { hostname: "laptop.local", os: "macOS 27.2.1" },
      ssh_hosts: [{ alias: "windows", hostname: "Workstation-01.tailnet.ts.net" }],
      tailscale: {
        tailnet: "example-tailnet.ts.net",
        self: { name: "laptop", ip: "100.64.0.11", os: "macOS" },
        peers: [
          { ...winSelf, online: true, ping_ms: 8 },
          { name: "phone", ip: "100.64.0.12", os: "iOS", online: true, ping_ms: 93 },
        ],
        serve: [],
      },
      ports: [],
      remote: {},
    },
  };
  const windowsEntry = {
    machine: "windows",
    at: 1700000001000,
    result: {
      system: { hostname: "WORKSTATION", os: "Microsoft Windows 11 Pro" },
      tailscale: null,
      ports: [],
      remote: null,
    },
  };
  // WSL on the same Windows host: same address, but no Tailscale of its own.
  const buildServerEntry = {
    machine: "build-server",
    at: 1700000001000,
    result: { system: { hostname: "workstation", os: "Ubuntu 24.04.5 LTS" }, tailscale: null, ports: [], remote: null },
  };

  const { models } = buildMachineModels({
    machinesList: [
      { name: null, layout: "ready" },
      { name: "windows", layout: "ready" },
      { name: "build-server", layout: "ready" },
    ],
    agentsList: [],
    spacesList: [],
    collectEntries: [localEntry, windowsEntry, buildServerEntry],
    localEntry,
    limitsMap: {},
  });

  assert.deepEqual(models.map((m) => m.key).sort(), ["build-server", "local", "phone", "windows"]);
  const summary = buildShellSummary({
    machinesList: [
      { name: null, layout: "ready" },
      { name: "windows", layout: "ready" },
      { name: "build-server", layout: "ready" },
    ],
    spacesList: [],
    agentsList: [],
    terminalsList: [],
    panesList: [],
    collectEntries: [localEntry, windowsEntry, buildServerEntry],
    localEntry,
  });
  assert.equal(summary.totalMachines, models.length);
  assert.equal(summary.onlineMachines, models.filter((m) => m.online).length);

  const win = models.find((m) => m.key === "windows");
  assert.equal(win.herdrName, "windows");
  assert.equal(win.inTailscale, true);
  assert.equal(win.pingMs, 8);
  assert.equal(models.find((m) => m.key === "build-server").inTailscale, false);
});

test("all SIZES and PALETTE references in mods/ are valid keys in palette.js", async () => {
  const { readdirSync, statSync, readFileSync } = await import("node:fs");
  const { join, resolve } = await import("node:path");
  const { SIZES, PALETTE } = await import("./palette.js");

  const validSizes = new Set(Object.keys(SIZES));
  const validPalette = new Set(Object.keys(PALETTE));

  const modsDir = resolve("mods");
  const jsFiles = [];

  function collectJs(dir) {
    for (const entry of readdirSync(dir)) {
      const fullPath = join(dir, entry);
      const st = statSync(fullPath);
      if (st.isDirectory()) {
        collectJs(fullPath);
      } else if (entry.endsWith(".js")) {
        jsFiles.push(fullPath);
      }
    }
  }

  collectJs(modsDir);
  assert(jsFiles.length > 0, "Expected to find .js files in mods/");

  const invalidRefs = [];

  for (const file of jsFiles) {
    const code = readFileSync(file, "utf8");
    for (const match of code.matchAll(/\bSIZES\.(\w+)/g)) {
      const key = match[1];
      if (!validSizes.has(key)) {
        invalidRefs.push(`${file}: invalid SIZES.${key}`);
      }
    }
    for (const match of code.matchAll(/\bPALETTE\.(\w+)/g)) {
      const key = match[1];
      if (!validPalette.has(key)) {
        invalidRefs.push(`${file}: invalid PALETTE.${key}`);
      }
    }
  }

  assert.deepEqual(invalidRefs, []);
});
