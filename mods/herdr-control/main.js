// Herdr Control — root view, shell (sidebar + top bar), and screen routing.
//
// Screenshot commands use `herdr-app do herdr-control.<command>`. See CONTRACT.md.
// Legacy tab props "goto", "agentsTab", "view", "machine", and "stream" still support
// redirecting the layout. Close the redirect tab after use.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, Popover, Switch } from "gpui-base";
import {
  props,
  shared,
  setShared,
  run,
  exec,
  keys,
  layout,
  nextCommand,
  theme,
  checking,
  openOverlay,
  closeOverlay,
  settings,
  window as hostWindow,
} from "herdr";
import * as palette from "./palette.js";
import {
  SCREEN_KEY,
  VIEW_KEY,
  RANGE_KEY,
  AGENTS_TAB_KEY,
  MACHINE_KEY,
  inControlLayout,
  showView,
  jump,
  currentView,
  startView,
} from "./nav.js";
import { agyVersion, askingLimits, refreshLimits, startCollector } from "./collector.js";
import {
  PAGE_SIZE,
  imageKey,
  imagesFor,
  imagesSnapshot,
  startImages,
  stepImage,
  toggleCompare,
} from "./images.js";
import { dashboardFocus, dashboardSpaces, readDashboard } from "./source.js";
import { dashboardNow, isDemo, setDemo } from "./demo-mode.js";
import { TOGGLE_DEMO_COMMAND } from "./demo.js";
import {
  STREAM_KEY,
  isStreaming,
  maskBranch,
  maskHost,
  maskIp,
  maskUser,
  maskTailnet,
  maskAvatar,
  maskPath,
  maskContainer,
  maskError,
  maskTitle,
} from "./mask.js";
import { PRICES } from "./prices.js";
import { CATALOG, loadCatalog } from "./catalog.js";
import * as dataModule from "./data.js";
import * as uiModule from "./ui.js";
import { renderOverview } from "./screens/overview.js";
import { renderSpaces } from "./screens/spaces.js";
import { renderMachines } from "./screens/machines.js";
import { renderPorts } from "./screens/ports.js";
import { renderAgents, AGENTS_TABS } from "./screens/agents.js";
import { renderApprovals } from "./screens/approvals.js";
import { renderAside } from "./screens/aside.js";
import { renderImages } from "./screens/images.js";
import { renderImageViewer } from "./screens/image-viewer.js";

const { PALETTE, SIZES, RADII, monoFont, textFont, monoTheme } = palette;
const { SCREENS, SCREEN_TITLES, RANGE_OPTIONS, formatClock, buildShellSummary } = dataModule;
const { iconOf, chip, horizontalBar } = uiModule;

const SCREEN_STORAGE_KEY = "herdr-control.screen";
const STREAM_STORAGE_KEY = "herdr-control.stream";
const USAGE_SHEET_KEY = "herdr-control.usageSheet";
const USAGE_SHEET_WIDTH = 340;
const USAGE_SETTINGS_KEY = "herdr-control.usageSettings";
const usageModeKey = (id) => `herdr-control.usageVisibility.${id}`;

function setUsageMode(id, mode) {
  const key = usageModeKey(id);
  try {
    localStorage.setItem(key, mode);
  } catch {
    // Keep the choice for this session when storage is unavailable.
  }
  setShared(key, mode);
}

function usageSettings() {
  return v_flex().id("usage-settings").w_full().flex_none().gap(6)
    .child(div().text_color(PALETTE.muted).child("Auto shows usage today or a current limit."))
    .children(dataModule.USAGE_PROVIDERS.map(({ id, label }) => {
      const current = dataModule.usageMode(shared(usageModeKey(id)));
      return h_flex().w_full().items_center().gap(4)
        .child(div().flex_1().min_w(0).truncate().text_color(PALETTE.text).child(label))
        .children(["Auto", "Always", "Hidden"].map((name) => {
          const mode = name.toLowerCase();
          return chip({
            id: `usage-${id}-${mode}`, label: name, active: current === mode, px: 7,
            onClick: () => setUsageMode(id, mode),
          }).role("button").accessibility_label(`${label} ${name}${current === mode ? ", selected" : ""}`);
        }));
    }));
}
// The columns of the closed Usage card; its bars take the rest.
const USAGE_NAME_WIDTH = 64;
const USAGE_LABEL_WIDTH = 44;
const USAGE_PERCENT_WIDTH = 32;
const DEMO_MACHINE_KEY = "herdr-control.demoMachine";
const LEGACY_STATUS_KEY = "herdr-control.demoHiddenStatus";
const NAV_TERMINAL_CONTROLS = {
  topPadding: 10,
  borderWidth: 1,
  gap: 6,
  headingHeight: 20,
  buttonHeight: 24,
  errorHeight: 28,
};

// Color only when it matters: scarce or used up.
const usageBarColor = (tone) =>
  tone === "out" ? PALETTE.danger : tone === "scarce" ? PALETTE.warn : PALETTE.mono;
const usageTextColor = (tone) =>
  tone === "out" ? PALETTE.danger : tone === "scarce" ? PALETTE.warn : PALETTE.muted;
// A used up limit keeps a full, colored track, because an empty bar shows no color.
const usageBar = ({ remaining, tone }, height) => horizontalBar({
  ratio: (remaining ?? 0) / 100,
  height,
  color: usageBarColor(tone),
  trackColor: tone === "out" ? PALETTE.dangerBorder : PALETTE.track,
});

/** Always in sight: each program with its limits by name. A click opens the sheet upwards. */
function renderSidebarUsage(card, { narrow = false, available, width, height }) {
  const open = shared(USAGE_SHEET_KEY) === true;
  const { paddingY, borderWidth, textHeight, rowGap, rail } = dataModule.USAGE_CARD_METRICS;
  const closed = dataModule.fitUsageCard(card, available, { narrow }) ?? {
    programs: [], gap: 0, height: textHeight + 2 * (paddingY + borderWidth),
  };
  const words = dataModule.describeUsage(card) || "Usage · Manage providers";
  const text = (child, color) => div().h(textHeight).line_height(`${textHeight}px`)
    .text_color(color).child(child);
  const percent = (row) => text(row.value, usageTextColor(row.tone))
    .flex_none().whitespace_nowrap().font_family(monoFont()).text_right();
  const label = (row) => text(row.label, PALETTE.muted).truncate();

  const wideRow = (item) => (row) =>
    h_flex().id(`sidebar-usage-${item.id}-${row.key}`).w_full().h(textHeight).items_center().gap(6)
      .child(label(row).w(USAGE_LABEL_WIDTH).flex_none())
      .child(div().flex_1().min_w(0).child(usageBar(row, 4)))
      .when(row.value !== "", (el) => el.child(percent(row).w(USAGE_PERCENT_WIDTH)));
  const railRow = (item) => (row) =>
    v_flex().id(`sidebar-usage-${item.id}-${row.key}`).w_full().gap(rail.barGap)
      .child(row.stacked
        ? v_flex().w_full().child(label(row).w_full()).child(percent(row).w_full())
        : h_flex().w_full().h(textHeight).child(label(row).flex_1().min_w(0)).child(percent(row)))
      .child(usageBar(row, rail.barHeight));

  const program = (item) => {
    const name = text(item.label, PALETTE.text).truncate();
    return narrow
      ? v_flex().id(`sidebar-usage-${item.id}`).w_full().gap(rail.rowGap)
          .child(name.w_full()).children(item.rows.map(railRow(item)))
      : h_flex().id(`sidebar-usage-${item.id}`).w_full().items_center().gap(6)
          .child(name.w(USAGE_NAME_WIDTH).flex_none())
          .child(v_flex().flex_1().min_w(0).gap(rowGap).children(item.rows.map(wideRow(item))));
  };

  const trigger = v_flex()
    .id("sidebar-usage")
    .w(width)
    .h(closed.height)
    .px(narrow ? 4 : 10)
    .py(paddingY)
    .gap(closed.gap)
    .rounded(RADII.inner)
    .bg(open ? PALETTE.raisedHover : PALETTE.raised)
    .border(borderWidth)
    .border_color(open ? PALETTE.lineStrong : PALETTE.line)
    .text_size(SIZES.xs)
    .cursor_pointer()
    .hover((s) => s.bg(PALETTE.raisedHover).border_color(PALETTE.lineStrong))
    .role("button")
    .accessibility_label(`${open ? "Close" : "Show"} usage limits and provider settings.\n${words}`)
    .tooltip(words)
    .when(!card.length, (el) => el.child(text(narrow ? "Usage" : words, PALETTE.text)))
    .children(closed.programs.map(program));

  return Popover.new("usage-popover")
    .open(open)
    .on_open_change((next) => setShared(USAGE_SHEET_KEY, next))
    .anchor("bottom_left")
    .trigger(trigger)
    .content(renderUsageSheet(card, height));
}

function renderUsageSheet(card, height) {
  const asking = askingLimits();
  const settings = shared(USAGE_SETTINGS_KEY) === true;
  const quiet = (text) => div().text_size(SIZES.xs).text_color(PALETTE.muted).child(text);
  const limitRow = (item, limit) =>
    v_flex().id(`usage-limit-${item.id}-${limit.key}`).w_full().gap(4)
      .child(
        h_flex().w_full().items_baseline().gap(8)
          .child(div().flex_none().text_color(PALETTE.text).child(limit.name))
          .child(div().flex_1().min_w(0).truncate().text_color(PALETTE.muted).child(limit.separateDetail ? "" : limit.detail))
          .child(div().flex_none().whitespace_nowrap().font_family(monoFont())
            .text_color(usageTextColor(limit.tone)).child(limit.left)),
      )
      .when(limit.separateDetail, (el) => el.child(quiet(limit.detail)))
      .child(usageBar(limit, 6));

  return v_flex()
    .id("usage-sheet")
    .w(USAGE_SHEET_WIDTH)
    .max_h(Math.max(160, height - 120))
    .overflow_y_scrollbar()
    .mb(6)
    .p(14)
    .gap(12)
    .rounded(RADII.card)
    .bg(PALETTE.surface)
    .border(1)
    .border_color(PALETTE.lineStrong)
    .font_family(textFont())
    .text_size(SIZES.xs)
    .child(
      h_flex().w_full().flex_none().items_center().justify_between()
        .child(div().text_size(SIZES.title).font_bold().text_color(PALETTE.text).child("Usage limits"))
        .child(chip({
          id: "usage-providers", label: "Providers", active: settings,
          onClick: () => setShared(USAGE_SETTINGS_KEY, !settings),
        }))
        .child(chip({
          id: "usage-refresh",
          label: asking ? "Asking…" : "Refresh",
          onClick: asking ? null : (_e, cx) => cx.spawn(() => refreshLimits()),
        })),
    )
    .when(settings, (el) => el.child(usageSettings()))
    .when(!card.length && !settings, (el) => el.child(quiet("No providers shown. Choose Providers to manage.")))
    .children(card.map((item) =>
      v_flex().id(`usage-program-${item.id}`).w_full().flex_none().gap(7)
        .pt(12).border_t(1).border_color(PALETTE.line)
        .child(h_flex().w_full().items_baseline().justify_between()
          .child(div().text_size(SIZES.sm).font_bold().text_color(PALETTE.text).child(item.label))
          .child(quiet("Last read " + item.measured).font_family(monoFont())))
        .when(Boolean(item.notice), (el) => el.child(div().text_color(PALETTE.danger).child(item.notice)))
        .children(item.limits.map((limit) => limitRow(item, limit)))
        .when(Boolean(item.problem), (el) => el.child(quiet(item.problem)))
        .when(!item.problem && !item.notice && item.limits.length === 0, (el) => el.child(quiet("No limits known")))
        .child(quiet(item.today))));
}

export default class HerdrControl extends View {
  init(initProps, cx) {
    const p = { ...(initProps ?? {}), ...(props() ?? {}) };
    if (p.part === "status") {
      this.part = "status";
      return;
    }
    if (p.part === "image-viewer") {
      this.initViewer(p, cx);
      return;
    }
    const hasGoto = typeof p?.goto === "string" && p.goto.length > 0;
    const isTerminalView = p?.view === "terminal";

    if ((hasGoto || isTerminalView) && p?.part == null) {
      this.gotoMode = true;
      const targetScreen = SCREENS.includes(p?.goto) ? p.goto : null;
      const targetView = isTerminalView ? "terminal" : "screen";
      this.gotoTarget =
        targetView === "terminal" && !targetScreen ? "terminal" : (targetScreen ?? "overview");

      if (!checking()) {
        if (targetScreen) {
          setShared(SCREEN_KEY, targetScreen);
          try {
            localStorage.setItem(SCREEN_STORAGE_KEY, targetScreen);
          } catch {}
        }
        if (AGENTS_TABS.includes(p?.agentsTab)) {
          setShared(AGENTS_TAB_KEY, p.agentsTab);
        }
        if (typeof p?.machine === "string" || p?.machine === null) {
          setShared(isDemo() ? DEMO_MACHINE_KEY : MACHINE_KEY, p.machine?.toLowerCase() ?? null);
        }
        if (p?.stream === true || p?.stream === false) {
          this.setStreaming(p.stream, null);
        }
        showView(targetView);
      }
      return;
    }

    this.gotoMode = false;
    this.embeddedPanel = p.part === "panel";
    const requested = p?.screen;
    if (SCREENS.includes(requested)) {
      this.screen = requested;
    } else {
      let saved = null;
      try {
        saved = localStorage.getItem(SCREEN_STORAGE_KEY);
      } catch {}
      this.screen = SCREENS.includes(saved) ? saved : "overview";
    }

    this.agentsTab = AGENTS_TABS.includes(p?.agentsTab) ? p.agentsTab : "now";
    this.agentsMachineFilter = "all";
    this.portsAccessFilter = "all";
    this.portsMachineFilter = "all";
    this.portsMachineMenuOpen = false;
    this.portsCollapsed = new Set();
    this.selectedMachine = typeof p?.machine === "string" ? p.machine.toLowerCase() : null;
    this.selectedDemoMachine = this.selectedMachine;
    this.selectedSpace = null;
    this.spaceCommits = new Map();
    this.spaceCommitsInFlight = new Set();
    this.pingHistory = new Map();
    this.pingLastAt = new Map();
    this.healthChecks = {};
    this.catalog = CATALOG;
    this.width = null;
    this.height = null;
    this.navHeights = { header: null, footer: null, footerRest: null, railHeader: null, railRest: null };
    this.blockedSince = new Map();
    this.confirmingApproval = null;
    this.sendingApproval = null;
    this.approvalError = null;
    this.confirmingTabClose = null;
    this.spacesError = null;
    this.navTerminalError = null;
    this.dockerLogError = null;
    this.images = null;
    this.imagesScope = "terminal";
    this.imagesLimit = PAGE_SIZE;
    this.imagesCompare = [];
    this.imagesWidth = null;

    // The panel and full tab both own their dashboard navigation and use the same collector path.
    this.part =
      p?.part === "nav" || p?.part === "content" || p?.part === "aside" ? p.part : null;
    if (this.part === "nav" || this.part === null) setShared(USAGE_SHEET_KEY, false);
    if (this.part === "nav") {
      setShared(SCREEN_KEY, "overview");
      setShared(VIEW_KEY, startView());
      setShared(MACHINE_KEY, null);
      setShared(DEMO_MACHINE_KEY, null);
      if (!AGENTS_TABS.includes(shared(AGENTS_TAB_KEY))) {
        setShared(AGENTS_TAB_KEY, "now");
      }
    } else if (this.part && AGENTS_TABS.includes(p?.agentsTab)) {
      setShared(AGENTS_TAB_KEY, p.agentsTab);
    }

    if (p?.stream === true) {
      this.setStreaming(true, null);
    } else if (p?.stream === false) {
      this.setStreaming(false, null);
    } else if (typeof shared(STREAM_KEY) !== "boolean") {
      let savedStream = false;
      try {
        savedStream = localStorage.getItem(STREAM_STORAGE_KEY) === "1";
      } catch {}
      setShared(STREAM_KEY, savedStream);
    }

    for (const { id } of dataModule.USAGE_PROVIDERS) {
      const key = usageModeKey(id);
      if (shared(key) != null) continue;
      let saved;
      try {
        saved = localStorage.getItem(key);
      } catch {}
      setShared(key, dataModule.usageMode(saved));
    }

    const savedRange = shared(RANGE_KEY);
    if (!RANGE_OPTIONS.includes(savedRange)) {
      setShared(RANGE_KEY, RANGE_OPTIONS[0]);
    }

    if (!checking()) {
      cx.timer.every(30000, (tickCx) => {
        tickCx.notify();
        this.images?.retry(tickCx);
      });
      this.collector = startCollector(this.part, cx);
      if (this.part === "nav" || this.part === null) {
        if (isDemo()) {
          this.prepareDemoLayout();
          setDemo(true);
        } else if (this.part === "nav") {
          this.restoreLegacyStatus();
        }
        cx.spawn(async (taskCx) => {
          for (;;) {
            const command = await nextCommand();
            if (this.part === "nav" || !inControlLayout()) this.handleCommand(command, taskCx);
          }
        });
      }
      if ((this.part === "content" || this.part === null) && this.currentScreen() === "spaces") {
        this.ensureSelectedSpaceCommits(dashboardSpaces(), cx);
      }
    }
  }

  handleCommand(command, cx) {
    if (command === TOGGLE_DEMO_COMMAND) {
      const enableDemo = !isDemo();
      if (enableDemo) this.prepareDemoLayout();
      setDemo(enableDemo);
      if (!enableDemo) {
        this.restoreLegacyStatus();
        this.collector?.trigger(cx);
        this.images?.trigger(cx);
      }
      cx.notify();
    } else if (command === "stream-on" || command === "stream-off") {
      this.setStreaming(command === "stream-on", cx);
    } else if (command === "usage-expand" || command === "usage-collapse") {
      setShared(USAGE_SHEET_KEY, command === "usage-expand");
      cx.notify();
    } else if (typeof command === "string" && command.startsWith("goto-")) {
      const target = command.slice(5);
      const tab = target.startsWith("agents-") ? target.slice(7) : null;
      if (AGENTS_TABS.includes(tab)) {
        this.setAgentsTab(tab);
        this.selectScreen("agents", cx);
      } else if (target !== "agents") {
        this.selectScreen(target, cx);
      }
    }
  }

  initViewer(p, cx) {
    this.part = "image-viewer";
    this.viewer = {
      id: typeof p.id === "string" ? p.id : null,
      compare: Array.isArray(p.compare) && p.compare.length === 2 ? p.compare.map(String) : null,
      mode: "fit",
      area: null,
    };
    this.overlayId = typeof p.overlay === "string" ? p.overlay : null;
    this.viewerFocus = null;
    try {
      this.viewerFocus = cx.focus_handle();
      this.viewerFocus.focus();
    } catch {}
  }

  refocusViewer() {
    try {
      this.viewerFocus?.focus();
    } catch {}
  }

  closeViewer() {
    if (this.overlayId) {
      try {
        closeOverlay(this.overlayId);
      } catch {}
    }
  }

  viewerZoom() {
    if (isDemo()) return 1;
    try {
      const zoom = Number(settings()?.zoom);
      return Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    } catch {
      return 1;
    }
  }

  stepViewer(delta, cx) {
    const view = this.viewer;
    const items = imagesSnapshot().items;
    const current = items.find((item) => imageKey(item) === view.id);
    if (!current) return;
    view.id = stepImage(imagesFor(items, current.terminal), view.id, delta);
    this.refocusViewer();
    cx.notify();
  }

  renderViewer(cx) {
    const view = this.viewer;
    const zoom = this.viewerZoom();
    return renderImageViewer({
      ui: uiModule,
      palette,
      snapshot: imagesSnapshot(),
      now: dashboardNow(),
      streaming: isStreaming(),
      id: view.id,
      compare: view.compare,
      mode: view.mode,
      zoom,
      area: view.area,
      focus: this.viewerFocus,
      onArea: (size, sizeCx) => {
        const next = { w: Math.round(size.width / zoom), h: Math.round(size.height / zoom) };
        if (view.area?.w === next.w && view.area?.h === next.h) return;
        view.area = next;
        sizeCx.notify();
      },
      onMode: (mode, clickCx) => {
        view.mode = mode;
        this.refocusViewer();
        clickCx.notify();
      },
      onStep: (delta, clickCx) => this.stepViewer(delta, clickCx),
      onSwap: (clickCx) => {
        view.compare = [view.compare[1], view.compare[0]];
        this.refocusViewer();
        clickCx.notify();
      },
      onSingle: (clickCx) => {
        view.id = view.compare?.[0] ?? view.id;
        view.compare = null;
        this.refocusViewer();
        clickCx.notify();
      },
      onClose: () => this.closeViewer(),
      onKey: (event, keyCx) => {
        if (view.compare) return;
        if (event.key === "left") this.stepViewer(-1, keyCx);
        else if (event.key === "right") this.stepViewer(1, keyCx);
      },
    });
  }

  ensureImages(cx) {
    if (this.images || this.part === "content" || this.part === "aside" || isDemo() || checking()) return;
    this.images = startImages(this.part, cx);
  }

  openImageViewer(props) {
    try {
      openOverlay({
        mod: "herdr-control",
        kind: "dialog",
        width: 0.95,
        height: 0.93,
        frame: "none",
        props: { part: "image-viewer", ...props },
      });
    } catch {}
  }

  prepareDemoLayout() {
    if (!inControlLayout()) return;
    showView("screen");
    // Existing layouts may still use Herdr's live status bar.
    const status = layout()?.children?.find((node) => node.id === "work")
      ?.children?.find((node) => node.id === "status");
    if (status?.content?.mod === "workspace-status" && !status.hidden) {
      run("layout.hide", { id: "status" });
      setShared(LEGACY_STATUS_KEY + "." + shared("layout"), true);
    }
  }

  restoreLegacyStatus() {
    const key = LEGACY_STATUS_KEY + "." + shared("layout");
    if (shared(key) !== true || !inControlLayout()) return;
    run("layout.show", { id: "status" });
    setShared(key, null);
  }

  currentAgentsTab() {
    if (this.part) {
      const t = shared(AGENTS_TAB_KEY);
      if (AGENTS_TABS.includes(t)) return t;
    }
    return this.agentsTab;
  }

  setAgentsTab(tab) {
    this.agentsTab = tab;
    if (this.part) setShared(AGENTS_TAB_KEY, tab);
  }

  currentScreen() {
    if (this.part) {
      const s = shared(SCREEN_KEY);
      if (SCREENS.includes(s)) return s;
    }
    return this.screen;
  }

  isActive(id) {
    if (this.part !== "nav") return this.currentScreen() === id;
    return currentView() === "screen" && this.currentScreen() === id;
  }

  selectScreen(screen, cx) {
    if (!SCREENS.includes(screen)) return;
    if (this.part) {
      setShared(SCREEN_KEY, screen);
      showView("screen");
    }
    this.screen = screen;
    try {
      localStorage.setItem(SCREEN_STORAGE_KEY, screen);
    } catch {}
    if (screen === "spaces") {
      this.ensureSelectedSpaceCommits(dashboardSpaces(), cx);
    }
    cx.notify();
  }

  setStreaming(next, cx) {
    const val = Boolean(next);
    try {
      localStorage.setItem(STREAM_STORAGE_KEY, val ? "1" : "0");
    } catch {}
    setShared(STREAM_KEY, val);
    cx?.notify?.();
  }

  shortErrorReason(err) {
    const raw = String(err?.message ?? err ?? "command failed").trim();
    const first = raw.split(/\r?\n/)[0]?.trim() || "command failed";
    return first.length > 90 ? `${first.slice(0, 87)}...` : first;
  }

  setActionError(target, message, cx) {
    if (target === "nav") {
      this.navTerminalError = message;
    } else if (target === "approvals") {
      this.approvalError = message;
    } else {
      this.spacesError = message ? { scope: target, message } : null;
    }
    cx?.notify?.();
  }

  returnToTerminal() {
    if (isDemo() || this.embeddedPanel) return;
    if (this.part === "nav" || inControlLayout()) {
      showView("terminal");
      return;
    }
    const termAddr = dashboardFocus()?.terminal;
    if (termAddr) {
      run("terminal.show", { terminal: termAddr });
    }
  }

  createSpaceFromUi(target, cx) {
    if (isDemo()) return;
    this.setActionError(target, null, null);
    try {
      run("space.new", { machine: "" });
      this.returnToTerminal();
    } catch (err) {
      this.setActionError(target, `Could not open space: ${this.shortErrorReason(err)}`, cx);
    }
  }

  createTerminalFromUi(spaceId, target, cx) {
    if (isDemo()) return;
    this.setActionError(target, null, null);
    try {
      if (!spaceId) {
        run("space.new", { machine: "" });
      } else {
        run("tab.new", { space: spaceId });
      }
      this.returnToTerminal();
    } catch (err) {
      this.setActionError(target, `Could not open terminal: ${this.shortErrorReason(err)}`, cx);
    }
  }

  selectSpaceAndTab(spaceId, tabId, cx) {
    if (isDemo()) return;
    this.navTerminalError = null;
    try {
      run("space.select", { id: spaceId });
      run("tab.select", { id: tabId });
      this.returnToTerminal();
    } catch (err) {
      this.navTerminalError = `Could not select terminal: ${this.shortErrorReason(err)}`;
      cx?.notify?.();
    }
  }

  closeTabFromSpaces(tabId, cx) {
    if (isDemo()) return;
    this.spacesError = null;
    try {
      run("tab.close", { id: tabId, confirmed: true });
      this.confirmingTabClose = null;
      cx?.notify?.();
    } catch (err) {
      this.confirmingTabClose = null;
      this.spacesError = {
        scope: "terminals",
        message: `Could not close terminal: ${this.shortErrorReason(err)}`,
      };
      cx?.notify?.();
    }
  }

  openContainerLogs(machine, container, spacesList, containerKey, cx) {
    if (isDemo() || isStreaming()) return;
    const spec = dataModule.buildDockerLogsTabSpec(container?.name);
    if (!spec.ok) {
      this.dockerLogError = {
        machineKey: machine?.key ?? null,
        containerKey,
        message: spec.error,
      };
      cx?.notify?.();
      return;
    }
    if (!machine?.isHerdrMachine || !machine?.herdrName) {
      this.dockerLogError = {
        machineKey: machine?.key ?? null,
        containerKey,
        message: "Could not open a tab for this machine",
      };
      cx?.notify?.();
      return;
    }
    try {
      const list = spacesList ?? dashboardSpaces() ?? [];
      const targetSpace =
        list.find((s) => s && s.machine === machine.herdrName && s.active) ??
        list.find((s) => s && s.machine === machine.herdrName) ??
        null;
      if (targetSpace) {
        const args = {
          space: targetSpace.id,
          name: spec.tabName,
          argv: spec.argv,
        };
        if (targetSpace.folder) args.folder = targetSpace.folder;
        jump("tab.new", args);
      } else {
        jump("space.new", {
          machine: machine.herdrName,
          tab: spec.tabName,
          argv: spec.argv,
        });
      }
      this.dockerLogError = null;
      cx?.notify?.();
    } catch (err) {
      this.dockerLogError = {
        machineKey: machine?.key ?? null,
        containerKey,
        message: `Could not open logs: ${this.shortErrorReason(err)}`,
      };
      cx?.notify?.();
    }
  }

  trackBlockedSince(agentsList) {
    const now = Date.now();
    const activeBlocked = new Set();
    for (const a of agentsList ?? []) {
      if (a && a.status === "blocked") {
        activeBlocked.add(a.address);
        if (!this.blockedSince.has(a.address)) {
          this.blockedSince.set(a.address, now);
        }
      }
    }
    for (const key of this.blockedSince.keys()) {
      if (!activeBlocked.has(key)) {
        this.blockedSince.delete(key);
      }
    }
    if (this.confirmingApproval && !activeBlocked.has(this.confirmingApproval.address)) {
      this.confirmingApproval = null;
    }
  }

  recordPingSamples(collectEntries) {
    if (!this.pingHistory) this.pingHistory = new Map();
    if (!this.pingLastAt) this.pingLastAt = new Map();

    const entries = collectEntries ?? [];
    const localEntry = entries.find((e) => e && e.machine === null);
    const localRes = localEntry?.result ?? null;
    const selfNames = new Set(
      [localRes?.tailscale?.self?.name, localRes?.system?.hostname]
        .filter(Boolean)
        .map((n) => String(n).toLowerCase()),
    );

    const pushSample = (key, ts, ms) => {
      if (!key || typeof ms !== "number" || !Number.isFinite(ms)) return;
      const arr = this.pingHistory.get(key) ?? [];
      arr.push({ ts, ms });
      if (arr.length > 60) arr.splice(0, arr.length - 60);
      this.pingHistory.set(key, arr);
    };

    for (const entry of entries) {
      if (!entry || typeof entry.at !== "number" || !entry.result) continue;
      const sourceKey = entry.machine === null ? "local" : String(entry.machine).toLowerCase();
      if (this.pingLastAt.get(sourceKey) === entry.at) continue;
      this.pingLastAt.set(sourceKey, entry.at);

      const peers = entry.result?.tailscale?.peers ?? [];
      if (entry.machine === null) {
        for (const peer of peers) {
          if (peer?.name && peer.online && typeof peer.ping_ms === "number") {
            pushSample(String(peer.name).toLowerCase(), entry.at, peer.ping_ms);
          }
        }
      } else {
        let bestLocalPing = null;
        for (const peer of peers) {
          if (
            peer?.name &&
            selfNames.has(String(peer.name).toLowerCase()) &&
            typeof peer.ping_ms === "number"
          ) {
            bestLocalPing =
              bestLocalPing === null ? peer.ping_ms : Math.min(bestLocalPing, peer.ping_ms);
          }
        }
        if (bestLocalPing !== null) {
          pushSample("local", entry.at, bestLocalPing);
        }
      }
    }
  }

  resolveSelectedSpace(spacesList) {
    const list = spacesList ?? [];
    return (
      list.find((s) => s && s.id === this.selectedSpace) ??
      list.find((s) => s && s.active) ??
      list[0] ??
      null
    );
  }

  ensureSelectedSpaceCommits(spacesList, cx, opts = {}) {
    const sel = this.resolveSelectedSpace(spacesList);
    if (sel) this.ensureSpaceCommits(sel, cx, opts);
  }

  ensureSpaceCommits(space, cx, { force = false } = {}) {
    if (isDemo() || checking() || !space || !space.folder || !cx) return;
    if (!this.spaceCommits) this.spaceCommits = new Map();
    if (!this.spaceCommitsInFlight) this.spaceCommitsInFlight = new Set();

    const key = `${space.id}|${space.machine ?? "local"}|${space.folder}`;
    if (this.spaceCommitsInFlight.has(key)) return;

    const prev = this.spaceCommits.get(key);
    if (!force && prev && !prev.loading && typeof prev.at === "number" && Date.now() - prev.at < 30000) {
      return;
    }

    this.spaceCommitsInFlight.add(key);
    this.spaceCommits.set(key, {
      commits: prev?.commits ?? [],
      errorKind: prev?.errorKind ?? null,
      error: prev?.error ?? null,
      loading: true,
      at: prev?.at ?? 0,
    });

    cx.spawn(async (asyncCx) => {
      if (isDemo()) {
        this.spaceCommits.delete(key);
        this.spaceCommitsInFlight.delete(key);
        return;
      }
      try {
        const opts = space.machine ? { on: space.machine, timeout: 10000 } : { timeout: 10000 };
        const res = await exec(
          "git",
          ["-C", space.folder, "log", "-4", "--format=%h%x09%s%x09%cr"],
          opts,
        );
        if (res && res.code === 0) {
          const commits = String(res.stdout || "")
            .split(/\r?\n/)
            .map((line) => line.trimEnd())
            .filter(Boolean)
            .map((line) => {
              const [hash = "", subject = "", relTime = ""] = line.split("\t");
              return { hash, subject, relTime };
            })
            .filter((c) => c.hash);
          this.spaceCommits.set(key, {
            commits,
            errorKind: null,
            error: null,
            loading: false,
            at: Date.now(),
          });
        } else {
          const rawErr = String(res?.stderr || res?.stdout || "").trim();
          const firstLine = (rawErr.split(/\r?\n/)[0] || "").trim();
          const notGit = firstLine.toLowerCase().includes("not a git repository");
          this.spaceCommits.set(key, {
            commits: [],
            errorKind: notGit ? "not-git" : "failed",
            error: firstLine || `exit code ${res?.code ?? "?"}`,
            loading: false,
            at: Date.now(),
          });
        }
      } catch (err) {
        const msg = String(err?.message ?? err ?? "").split(/\r?\n/)[0].trim();
        const notGit = msg.toLowerCase().includes("not a git repository");
        this.spaceCommits.set(key, {
          commits: [],
          errorKind: notGit ? "not-git" : "failed",
          error: msg || "could not run git",
          loading: false,
          at: Date.now(),
        });
      } finally {
        this.spaceCommitsInFlight.delete(key);
        asyncCx.notify();
      }
    });
  }

  ensureCatalog(cx) {
    if (this.catalogRequested || isDemo() || checking()) return;
    this.catalogRequested = true;
    cx.spawn(async (taskCx) => {
      if (isDemo()) {
        this.catalogRequested = false;
        return;
      }
      this.catalog = await loadCatalog();
      taskCx.notify();
    });
  }

  runAgentHealthChecks(targets, cx) {
    if (isDemo()) return;
    const valid = (targets ?? []).filter((t) => t && t.id && t.cmd);
    if (valid.length === 0 || checking()) return;

    const next = { ...this.healthChecks };
    for (const t of valid) {
      next[t.id] = { running: true, ok: null, version: null, error: null, at: null };
    }
    this.healthChecks = next;
    cx.notify();

    cx.spawn(async (asyncCx) => {
      await Promise.allSettled(
        valid.map(async (t) => {
          if (isDemo()) {
            delete this.healthChecks[t.id];
            return;
          }
          try {
            const res = /(^|[\\/])agy(\.exe)?$/i.test(t.cmd) && hostWindow()?.platform === "windows"
              ? { code: 0, stdout: await agyVersion() }
              : await exec(t.cmd, ["--version"], { timeout: 10000 });
            const raw = String(res?.stdout || res?.stderr || "").trim();
            const firstLine = (raw.split(/\r?\n/)[0] || "").trim().slice(0, 80);
            if (res && res.code === 0) {
              this.healthChecks = {
                ...this.healthChecks,
                [t.id]: {
                  running: false,
                  ok: true,
                  version: firstLine || "ok",
                  error: null,
                  at: Date.now(),
                },
              };
            } else {
              this.healthChecks = {
                ...this.healthChecks,
                [t.id]: {
                  running: false,
                  ok: false,
                  version: null,
                  error: firstLine || `exit code ${res?.code ?? "?"}`,
                  at: Date.now(),
                },
              };
            }
          } catch (err) {
            const msg = String(err?.message ?? err ?? "could not run").split(/\r?\n/)[0].trim().slice(0, 80);
            this.healthChecks = {
              ...this.healthChecks,
              [t.id]: {
                running: false,
                ok: false,
                version: null,
                error: msg || "could not run",
                at: Date.now(),
              },
            };
          }
        }),
      );
      asyncCx.notify();
    });
  }

  renderNavBadge(item, active) {
    if (item.badge === null || item.badge === undefined) return null;
    const isDanger = item.tone === "danger" && !active;
    const isWarn = item.tone === "warn" && !active;
    const bg = active
      ? PALETTE.onAccentSoft
      : isDanger
        ? PALETTE.dangerSoft
        : isWarn
          ? PALETTE.warnSoft
          : PALETTE.raised;
    const border = active
      ? PALETTE.onAccentBorder
      : isDanger
        ? PALETTE.dangerBorder
        : isWarn
          ? PALETTE.warnBorder
          : PALETTE.line;
    const color = active
      ? PALETTE.onAccent
      : isDanger
        ? PALETTE.danger
        : isWarn
          ? PALETTE.warn
          : PALETTE.mono;

    return div()
      .flex_none()
      .px(7)
      .py(2)
      .rounded(RADII.pill)
      .bg(bg)
      .border(1)
      .border_color(border)
      .text_size(SIZES.xs)
      .font_family(monoFont())
      .font_semibold()
      .text_color(color)
      .whitespace_nowrap()
      .child(String(item.badge));
  }

  renderNavTerminals(spacesList, panesList, listHeight, error) {
    const spacesAll = spacesList ?? [];
    const panesAll = panesList ?? [];
    const activeSpace = spacesAll.find((s) => s && s.active) ?? spacesAll[0] ?? null;
    const { headerHeight, tabHeight, tabGap, groupGap, moreHeight } =
      dataModule.SIDEBAR_TERMINAL_METRICS;
    const { groups, totalTabs, hiddenTabs } = dataModule.sidebarTerminalPreview(
      spacesAll, listHeight,
    );
    const { topPadding, borderWidth, gap, headingHeight, buttonHeight, errorHeight } = NAV_TERMINAL_CONTROLS;

    const smallBtn = (id, label, onClick) =>
      h_flex()
        .id(id)
        .flex_1()
        .h(buttonHeight)
        .px(6)
        .rounded(RADII.chip)
        .bg(PALETTE.raised)
        .border(1)
        .border_color(PALETTE.lineStrong)
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(SIZES.xs)
        .font_semibold()
        .text_color(PALETTE.text)
        .hover((s) => s.bg(PALETTE.raisedHover).border_color(PALETTE.accent))
        .on_click(onClick)
        .child(label);

    const listBody = v_flex()
      .w_full()
      .flex_none()
      .gap(groupGap)
      .when(totalTabs === 0, (el) => el.child(
        h_flex().h(tabHeight).items_center().px(6).text_size(SIZES.xs)
          .text_color(PALETTE.muted).child(spacesAll.length ? "No open terminals" : "No open spaces"),
      ))
      .children(
        groups.map(({ space: sp, tabs }) => {
          const spaceName = maskPath(sp.name || "—");
          return v_flex()
            .id(`nav-space-${sp.id}`)
            .w_full()
            .flex_none()
            .gap(tabGap)
            .child(
              h_flex()
                .w_full()
                .h(headerHeight)
                .flex_none()
                .items_center()
                .justify_between()
                .gap(4)
                .px(4)
                .child(
                  div()
                    .flex_1()
                    .min_w(0)
                    .truncate()
                    .text_size(SIZES.xs)
                    .font_bold()
                    .text_color(sp.active ? PALETTE.text : PALETTE.muted)
                    .child(spaceName),
                )
                .when(Boolean(sp.machine), (el) =>
                  el.child(
                    div()
                      .flex_none()
                      .max_w("55%")
                      .truncate()
                      .font_family(monoFont())
                      .text_size(SIZES.xs)
                      .text_color(PALETTE.muted)
                      .child(maskHost(sp.machine)),
                  ),
                ),
            )
            .children(
              tabs.map((tab) => {
                const lead =
                  panesAll.find((p) => p.tab === tab.id && p.program?.agent) ??
                  panesAll.find((p) => p.tab === tab.id);
                const rawLabel = tab.named
                  ? tab.name
                  : lead?.program?.name || tab.name || "Terminal";
                const tabLabel = maskTitle(rawLabel);
                const isCurrent = Boolean(sp.active && tab.active);

                return h_flex()
                  .id(`nav-tab-${tab.id}`)
                  .w_full()
                  .h(tabHeight)
                  .flex_none()
                  .px(8)
                  .gap(7)
                  .rounded(RADII.chip)
                  .items_center()
                  .cursor_pointer()
                  .bg(isCurrent ? PALETTE.raised : PALETTE.transparent)
                  .border(1)
                  .border_color(isCurrent ? PALETTE.lineStrong : PALETTE.transparent)
                  .hover((s) => s.bg(PALETTE.raisedHover).border_color(PALETTE.line))
                  .on_click((_e, cx) => this.selectSpaceAndTab(sp.id, tab.id, cx))
                  .child(uiModule.statusDot(tab.status ?? "idle", 7))
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .text_size(SIZES.xs)
                      .font_semibold()
                      .text_color(isCurrent ? PALETTE.text : PALETTE.muted)
                      .child(tabLabel),
                  );
              }),
            );
        }),
      )
      .when(hiddenTabs > 0, (el) => el.child(
        h_flex().id("nav-terminals-more").w_full().h(moreHeight).flex_none().px(8)
          .rounded(RADII.chip).items_center().cursor_pointer().role("button")
          .text_size(SIZES.xs).font_semibold().text_color(PALETTE.muted)
          .hover((s) => s.bg(PALETTE.raisedHover).text_color(PALETTE.text))
          .tooltip("Show terminals in Spaces")
          .on_click((_e, cx) => this.selectScreen("spaces", cx))
          .child(`+ ${hiddenTabs} more`),
      ));

    return v_flex()
      .id("nav-terminals-section")
      .w_full()
      .flex_none()
      .pt(topPadding)
      .border_t(borderWidth)
      .border_color(PALETTE.line)
      .gap(gap)
      .child(
        v_flex()
          .w_full()
          .flex_none()
          .gap(gap)
          .child(
            h_flex()
              .w_full()
              .h(headingHeight)
              .px(4)
              .items_center()
              .justify_between()
              .child(
                div()
                  .text_size(SIZES.xs)
                  .font_bold()
                  .text_color(PALETTE.muted)
                  .child("Terminals"),
              )
              .child(
                div()
                  .font_family(monoFont())
                  .text_size(SIZES.xs)
                  .text_color(PALETTE.muted)
                  .child(String(totalTabs)),
              ),
          )
          .child(
            h_flex()
              .w_full()
              .gap(5)
              .child(smallBtn("nav-new-space", "+ New space", (_e, cx) => this.createSpaceFromUi("nav", cx)))
              .child(
                smallBtn("nav-new-terminal", "+ Terminal", (_e, cx) =>
                  this.createTerminalFromUi(activeSpace?.id ?? null, "nav", cx),
                ),
              ),
          ),
      )
      .when(Boolean(error), (el) =>
        el.child(
          div()
            .flex_none()
            .w_full()
            .h(errorHeight)
            .px(7)
            .py(5)
            .rounded(RADII.chip)
            .bg(PALETTE.dangerSoft)
            .border(1)
            .border_color(PALETTE.dangerBorder)
            .text_size(SIZES.xs)
            .line_height(16)
            .text_color(PALETTE.danger)
            .truncate()
            .tooltip(error)
            .child(error),
        ),
      )
      .child(
        v_flex()
          .id("nav-terminals-preview")
          .w_full()
          .h(listHeight)
          .flex_none()
          .overflow_hidden()
          .child(listBody),
      );
  }

  renderNav(summary, narrow, live = {}) {
    const streaming = isStreaming();
    const showReturn = !this.embeddedPanel
      && (this.part === "nav" || inControlLayout() || Boolean(live.focusedInfo?.terminal));
    const height = this.height ?? viewportHeight();
    const { tailnetCompact } = dataModule.sidebarLayout(height);
    const now = dashboardNow();
    const modes = Object.fromEntries(dataModule.USAGE_PROVIDERS.map(({ id }) => [id, shared(usageModeKey(id))]));
    const usage = dataModule.buildUsageCard(dataModule.buildUsageRows(live.collectEntries ?? [], now, modes), now);
    const userHostText = summary.hostname ? maskUser(summary.userLine) : "—";
    const imageCount = imagesFor(imagesSnapshot().items, live.focusedInfo?.terminal).length;

    const items = [
      { id: "overview", label: "Overview", shortLabel: "Overview", icon: "overview", badge: null, tone: "normal" },
      { id: "spaces", label: "Spaces", shortLabel: "Space", icon: "spaces", badge: summary.spacesCount, tone: "normal" },
      {
        id: "machines",
        label: "Machines",
        shortLabel: "Machine",
        icon: "machines",
        badge: `${summary.onlineMachines}/${summary.totalMachines}`,
        tone: "normal",
      },
      {
        id: "ports",
        label: "Ports",
        shortLabel: "Port",
        icon: "ports",
        badge: summary.publicPorts !== null ? `${summary.publicPorts} public` : null,
        tone: summary.publicPorts > 0 ? "danger" : "normal",
      },
      { id: "agents", label: "Agents", shortLabel: "Agent", icon: "agents", badge: summary.agentsCount, tone: "normal" },
      {
        id: "images",
        label: "Images",
        shortLabel: "Image",
        icon: "images",
        badge: imageCount > 0 ? imageCount : null,
        tone: "normal",
      },
      {
        id: "approvals",
        label: "Approvals",
        shortLabel: "Approval",
        icon: "approvals",
        badge: summary.blockedAgents,
        tone: summary.blockedAgents > 0 ? "warn" : "normal",
      },
    ];

    const trackHeight = (part) => ({ width, height }, cx) => {
      if (this.navHeights[part] === height && this.navHeights[`${part}Width`] === width) return;
      this.navHeights[part] = height;
      this.navHeights[`${part}Width`] = width;
      cx.notify();
    };

    if (narrow) {
      const railPadding = 12;
      const railSpacer = 10;
      const railGap = 6;
      const available = dataModule.usageCardRoom({
        height,
        fixedHeights: [this.navHeights.railHeader, this.navHeights.railRest, 2 * railPadding + railSpacer + railGap],
      });
      return v_flex()
        .id("nav")
        .when(this.part === "nav", (el) => el.w_full())
        .when(this.part !== "nav", (el) => el.w(72))
        .h_full()
        .min_h(0)
        .flex_none()
        .overflow_y_scrollbar()
        .bg(PALETTE.surface)
        .border_r(1)
        .border_color(PALETTE.line)
        .px(6)
        .py(railPadding)
        .items_center()
        .child(
          v_flex()
            .id("nav-rail-header")
            .on_size_change(trackHeight("railHeader"))
            .w_full()
            .flex_none()
            .items_center()
            .gap(10)
            .child(
              h_flex()
                .size(32)
                .rounded(RADII.chip)
                .bg(PALETTE.accent)
                .items_center()
                .justify_center()
                .tooltip(`Herdr Control · ${userHostText}`)
                .child(iconOf("terminals", 16, PALETTE.onAccent)),
            )
            .child(
              v_flex()
                .w_full()
                .gap(4)
                .children(
                  items.map((item) => {
                    const active = this.isActive(item.id);
                    const tip = item.badge !== null ? `${item.label} (${item.badge})` : item.label;
                    return v_flex()
                      .id(`nav-${item.id}`)
                      .w_full()
                      .py(7)
                      .px(4)
                      .gap(3)
                      .rounded(RADII.inner)
                      .items_center()
                      .justify_center()
                      .cursor_pointer()
                      .tooltip(tip)
                      .bg(active ? PALETTE.accent : PALETTE.surface)
                      .text_color(active ? PALETTE.onAccent : PALETTE.muted)
                      .when(!active, (el) => el.hover((s) => s.bg(PALETTE.raised).text_color(PALETTE.text)))
                      .on_click((_e, cx) => this.selectScreen(item.id, cx))
                      .child(iconOf(item.icon, 16, active ? PALETTE.onAccent : PALETTE.muted))
                      .child(
                        div()
                          .w_full()
                          .text_center()
                          .text_size(SIZES.xs)
                          .font_semibold()
                          .truncate()
                          .child(item.shortLabel),
                      );
                  }),
                ),
            ),
        )
        .child(div().flex_1().min_h(railSpacer))
        .child(
          v_flex()
            .w_full()
            .flex_none()
            .gap(railGap)
            .items_center()
            .child(renderSidebarUsage(usage, {
              narrow: true, available, width: 60, height,
            }))
            .child(
              v_flex()
                .id("nav-rail-rest")
                .on_size_change(trackHeight("railRest"))
                .w_full()
                .flex_none()
                .gap(railGap)
                .items_center()
                .child(
                  h_flex()
                    .id("stream-switch-narrow-row")
                    .w_full()
                    .py(6)
                    .rounded(RADII.chip)
                    .items_center()
                    .justify_center()
                    .bg(streaming ? PALETTE.warnSoft : PALETTE.raised)
                    .border(1)
                    .border_color(streaming ? PALETTE.warnBorder : PALETTE.line)
                    .text_color(streaming ? PALETTE.warn : PALETTE.muted)
                    .hover((s) =>
                      s
                        .bg(streaming ? PALETTE.warnHover : PALETTE.raisedHover)
                        .border_color(streaming ? PALETTE.warn : PALETTE.lineStrong)
                        .text_color(streaming ? PALETTE.warn : PALETTE.text),
                    )
                    .child(
                      Switch.new("stream-switch-narrow")
                        .w_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_size(SIZES.xs)
                        .font_bold()
                        .cursor_pointer()
                        .tooltip(streaming ? "Streaming mode on" : "Turn on streaming mode")
                        .checked(streaming)
                        .on_change((next, cx) => this.setStreaming(next, cx))
                        .child(streaming ? "Stream" : "Hide"),
                    ),
                )
                .when(showReturn, (el) => el.child(
                  h_flex()
                    .id("return-terminal-narrow")
                    .w_full()
                    .h(34)
                    .rounded(RADII.chip)
                    .bg(PALETTE.raised)
                    .border(1)
                    .border_color(PALETTE.lineStrong)
                    .items_center()
                    .justify_center()
                    .cursor_pointer()
                    .tooltip("Back to terminal")
                    .hover((s) => s.bg(PALETTE.raisedHover).border_color(PALETTE.accent))
                    .on_click(() => this.returnToTerminal())
                    .child(iconOf("terminals", 16, PALETTE.text)),
                )),
            ),
        );
    }

    // macOS draws its traffic lights over a titlebar-less layout; keep the header below them.
    const topPadding = !this.embeddedPanel && trafficLightsOverNav() ? 38 : 14;
    const bottomPadding = 14;
    const navGap = 10;
    const error = !isDemo() && this.navTerminalError ? maskError(this.navTerminalError) : null;
    const controls = NAV_TERMINAL_CONTROLS;
    const controlsHeight = controls.topPadding + controls.borderWidth + controls.headingHeight
      + controls.buttonHeight + 2 * controls.gap + (error ? controls.errorHeight + controls.gap : 0);
    const { tabHeight, moreHeight } = dataModule.SIDEBAR_TERMINAL_METRICS;
    const insetHeight = topPadding + bottomPadding + 2 * navGap;
    // The terminal list comes first: the card gets what is left once the list has its reserve.
    const available = dataModule.usageCardRoom({
      height,
      fixedHeights: [this.navHeights.header, controlsHeight, insetHeight, navGap, this.navHeights.footerRest],
      listHeight: dataModule.sidebarListReserve(live.spacesList),
    });
    const { listHeight, scroll } = dataModule.sidebarListBudget({
      height,
      headerHeight: this.navHeights.header,
      footerHeight: this.navHeights.footer,
      controlsHeight,
      insetHeight,
      minListHeight: live.spacesList?.some((space) => space?.tabs?.length) ? moreHeight : tabHeight,
    });

    return v_flex()
      .id("nav")
      .when(this.part === "nav", (el) => el.size_full().min_h(0))
      .when(this.part !== "nav", (el) =>
        el.w(232).h_full().min_h(0).flex_none().border_r(1).border_color(PALETTE.line),
      )
      .bg(PALETTE.surface)
      .when(scroll, (el) => el.overflow_y_scrollbar())
      .px(10)
      .pt(topPadding)
      .pb(bottomPadding)
      .gap(navGap)
      .child(
        v_flex()
          .id("nav-header")
          .w_full()
          .flex_none()
          .on_size_change(trackHeight("header"))
          .gap(12)
          .child(
            h_flex()
              .w_full()
              .gap(9)
              .items_center()
              .px(4)
              .pb(12)
              .border_b(1)
              .border_color(PALETTE.line)
              .child(
                h_flex()
                  .size(32)
                  .flex_none()
                  .rounded(RADII.chip)
                  .bg(PALETTE.accent)
                  .items_center()
                  .justify_center()
                  .child(iconOf("terminals", 16, PALETTE.onAccent)),
              )
              .child(
                v_flex()
                  .flex_1()
                  .min_w(0)
                  .gap(1)
                  .child(
                    div()
                      .truncate()
                      .text_size(SIZES.md)
                      .font_bold()
                      .text_color(PALETTE.text)
                      .child("Herdr Control"),
                  )
                  .child(
                    div()
                      .truncate()
                      .text_size(SIZES.xs)
                      .font_family(monoFont())
                      .text_color(PALETTE.mono)
                      .child(userHostText),
                  ),
              ),
          )
          .child(
            v_flex()
              .w_full()
              .gap(4)
              .children(
                items.map((item) => {
                  const active = this.isActive(item.id);
                  const badgeEl = this.renderNavBadge(item, active);
                  return h_flex()
                    .id(`nav-${item.id}`)
                    .w_full()
                    .h(36)
                    .px(10)
                    .gap(9)
                    .rounded(RADII.inner)
                    .items_center()
                    .cursor_pointer()
                    .bg(active ? PALETTE.accent : PALETTE.surface)
                    .text_color(active ? PALETTE.onAccent : PALETTE.muted)
                    .when(!active, (el) => el.hover((s) => s.bg(PALETTE.raised).text_color(PALETTE.text)))
                    .on_click((_e, cx) => this.selectScreen(item.id, cx))
                    .child(
                      h_flex()
                        .size(26)
                        .flex_none()
                        .rounded(RADII.chip)
                        .bg(active ? PALETTE.onAccentSoft : PALETTE.rowBg)
                        .items_center()
                        .justify_center()
                        .child(iconOf(item.icon, 15, active ? PALETTE.onAccent : PALETTE.muted)),
                    )
                    .child(
                      div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(SIZES.sm)
                        .font_semibold()
                        .child(item.label),
                    )
                    .when(Boolean(badgeEl), (el) => el.child(badgeEl));
                }),
              ),
          ),
      )
      .child(this.renderNavTerminals(live.spacesList, live.panesList, listHeight, error))
      .child(
        v_flex()
          .id("nav-footer")
          .w_full()
          .flex_none()
          .on_size_change(trackHeight("footer"))
          .gap(navGap)
          .child(renderSidebarUsage(usage, {
            available, width: this.navHeights.footerWidth ?? 212, height,
          }))
          .child(
            v_flex()
              .id("nav-footer-rest")
              .on_size_change(trackHeight("footerRest"))
              .w_full()
              .flex_none()
              .gap(navGap)
              .child(
                h_flex()
                  .id("stream-switch-row")
                  .w_full()
                  .h(38)
                  .px(10)
                  .rounded(RADII.inner)
                  .items_center()
                  .bg(streaming ? PALETTE.warnSoft : PALETTE.raised)
                  .border(1)
                  .border_color(streaming ? PALETTE.warnBorder : PALETTE.line)
                  .text_color(streaming ? PALETTE.warn : PALETTE.muted)
                  .hover((s) =>
                    s
                      .bg(streaming ? PALETTE.warnHover : PALETTE.raisedHover)
                      .border_color(streaming ? PALETTE.warn : PALETTE.lineStrong)
                      .text_color(streaming ? PALETTE.warn : PALETTE.text),
                  )
                  .child(
                    Switch.new("stream-switch")
                      .w_full()
                      .h_full()
                      .flex()
                      .items_center()
                      .justify_between()
                      .gap(8)
                      .cursor_pointer()
                      .checked(streaming)
                      .on_change((next, cx) => this.setStreaming(next, cx))
                      .child(
                        div()
                          .min_w(0)
                          .truncate()
                          .text_size(SIZES.xs)
                          .font_bold()
                          .child(streaming ? "Streaming mode on" : "Streaming mode"),
                      )
                      .child(
                        h_flex()
                          .w(34)
                          .h(20)
                          .px(3)
                          .flex_none()
                          .rounded(RADII.pill)
                          .items_center()
                          .justify_end()
                          .when(!streaming, (el) => el.justify_start())
                          .bg(streaming ? PALETTE.warn : PALETTE.track)
                          .border(1)
                          .border_color(streaming ? PALETTE.warn : PALETTE.lineStrong)
                          .child(
                            div()
                              .size(14)
                              .rounded(14)
                              .bg(streaming ? PALETTE.onAccent : PALETTE.muted),
                          ),
                      ),
                  ),
              )
              .child(this.renderNavTailnet(summary, tailnetCompact, showReturn)),
          ),
      );
  }

  renderNavTailnet(summary, compact, showReturn) {
    const tailnetLabel = summary.tailnetName ? `Tailnet · ${maskTailnet(summary.tailnetName)}` : "Tailnet · —";
    const pingLabel = summary.pingMs !== null ? `${summary.pingMs} ms` : "—";
    const terminalCount = dataModule.countLabel(summary.liveTerminals, "terminal");
    const funnel = summary.funnelPort !== null ? `Funnel :${summary.funnelPort} open` : null;
    const stale = summary.staleAgeMin !== null ? `data from ${summary.staleAgeMin} min ago` : null;
    const error = !stale && !summary.tailnetName && summary.collectError !== dataModule.INVALID_COLLECTOR_RESULT
      ? summary.collectError : null;
    const dotColor = stale ? PALETTE.warn : summary.tailnetName ? PALETTE.ok : PALETTE.offline;
    const dot = div().size(7).flex_none().rounded(7).bg(dotColor);
    const name = div().flex_1().min_w(0).truncate().text_size(SIZES.xs)
      .font_semibold().text_color(PALETTE.text).child(tailnetLabel);
    const terminalIcon = iconOf("terminals", 14, PALETTE.text);
    const footer = h_flex()
      .w_full()
      .h(34)
      .px(10)
      .gap(8)
      .rounded(compact ? RADII.inner : RADII.chip)
      .bg(compact ? PALETTE.raised : PALETTE.surface)
      .border(1)
      .border_color(PALETTE.lineStrong)
      .items_center()
      .id(showReturn ? "return-terminal" : "tailnet-summary")
      .when(showReturn, (el) => el
        .cursor_pointer()
        .hover((s) => s.bg(PALETTE.raisedHover).border_color(PALETTE.accent))
        .on_click(() => this.returnToTerminal()));
    if (compact) {
      const details = [tailnetLabel, `${pingLabel} · ${terminalCount}`, funnel, stale, error];
      if (showReturn) details.push("Back to terminal");
      return footer.tooltip(details.filter(Boolean).join("\n")).child(dot).child(name)
        .when(showReturn, (el) => el.role("button").accessibility_label("Back to terminal").child(terminalIcon));
    }

    const detail = (text, color) => div().w_full().truncate().text_size(SIZES.xs).text_color(color).child(text);
    return v_flex()
      .id("tailnet-card")
      .w_full()
      .p(10)
      .gap(6)
      .rounded(RADII.inner)
      .bg(PALETTE.raised)
      .border(1)
      .border_color(PALETTE.line)
      .child(h_flex().w_full().items_center().gap(6).child(dot).child(name.tooltip(tailnetLabel)))
      .child(
        h_flex().w_full().items_center().gap(5).text_size(SIZES.xs)
          .child(
            div().font_family(monoFont()).font_semibold()
              .text_color(summary.pingMs !== null ? PALETTE.ok : PALETTE.muted)
              .child(pingLabel),
          )
          .child(div().text_color(PALETTE.muted).child(`· ${terminalCount}`)),
      )
      .when(funnel, (el) => el.child(detail(funnel, PALETTE.mono).font_family(monoFont())))
      .when(stale, (el) => el.child(detail(stale, PALETTE.warn).font_semibold()))
      .when(error, (el) => el.child(detail(error, PALETTE.warn)))
      .when(showReturn, (el) => el.child(
        footer.child(terminalIcon).child(
          div().flex_1().min_w(0).truncate().text_size(SIZES.xs)
            .font_bold().text_color(PALETTE.text).child("Back to terminal"),
        ),
      ));
  }

  renderTopBar(summary, narrow) {
    const streaming = isStreaming();
    const screenTitle = SCREEN_TITLES[this.currentScreen()] ?? "Overview";
    const fullTitle = streaming ? screenTitle : `${screenTitle} · Herdr Control`;
    const clock = formatClock(dashboardNow());
    const activeRange = RANGE_OPTIONS.includes(shared(RANGE_KEY))
      ? shared(RANGE_KEY)
      : RANGE_OPTIONS[0];

    const rangeControl = h_flex()
      .flex_none()
      .items_center()
      .p(3)
      .gap(2)
      .rounded(RADII.pill)
      .bg(PALETTE.surface)
      .border(1)
      .border_color(PALETTE.line)
      .children(
        RANGE_OPTIONS.map((opt) => {
          const active = activeRange === opt;
          return h_flex()
            .id(`range-${opt}`)
            .h(28)
            .px(11)
            .rounded(RADII.pill)
            .items_center()
            .justify_center()
            .cursor_pointer()
            .text_size(SIZES.xs)
            .font_bold()
            .when(active, (el) =>
              el
                .bg(PALETTE.raised)
                .border(1)
                .border_color(PALETTE.lineStrong)
                .text_color(PALETTE.text),
            )
            .when(!active, (el) =>
              el
                .text_color(PALETTE.muted)
                .hover((s) => s.text_color(PALETTE.text)),
            )
            .on_click((_e, cx) => {
              setShared(RANGE_KEY, opt);
              cx.notify();
            })
            .child(opt);
        }),
      );

    const bellButton = div()
      .id("topbar-bell")
      .relative()
      .size(36)
      .flex_none()
      .rounded(36)
      .bg(PALETTE.surface)
      .border(1)
      .border_color(PALETTE.lineStrong)
      .flex()
      .items_center()
      .justify_center()
      .cursor_pointer()
      .tooltip(
        summary.blockedAgents > 0
          ? `${summary.blockedAgents} pending approvals`
          : "No pending approvals",
      )
      .hover((s) => s.bg(PALETTE.raised).border_color(PALETTE.lineHover))
      .on_click((_e, cx) => this.selectScreen("approvals", cx))
      .child(iconOf("bell", 16, PALETTE.text))
      .when(summary.blockedAgents > 0, (el) =>
        el.child(
          h_flex()
            .absolute()
            .top(-4)
            .right(-4)
            .min_w(18)
            .h(18)
            .px(4)
            .rounded(RADII.pill)
            .bg(PALETTE.warn)
            .border(2)
            .border_color(PALETTE.bg)
            .items_center()
            .justify_center()
            .text_size(SIZES.xs)
            .font_extrabold()
            .font_family(monoFont())
            .text_color(PALETTE.onAccent)
            .child(String(summary.blockedAgents)),
        ),
      );

    const avatar = h_flex()
      .id("topbar-avatar")
      .size(36)
      .flex_none()
      .rounded(36)
      .bg(PALETTE.accent)
      .items_center()
      .justify_center()
      .text_size(SIZES.xs)
      .font_extrabold()
      .text_color(PALETTE.onAccent)
      .tooltip(streaming ? "Streaming mode on" : "Herdr Control · Control Room")
      .child(maskAvatar("HC"));

    const titleBlock = v_flex()
      .flex_1()
      .min_w(0)
      .gap(2)
      .child(
        h_flex()
          .items_center()
          .gap(8)
          .min_w(0)
          .child(
            div()
              .truncate()
              .text_size(SIZES.lg)
              .font_bold()
              .text_color(PALETTE.text)
              .child(fullTitle),
          )
          .when(streaming, (el) =>
            el.child(
              chip({
                label: "streaming mode",
                color: PALETTE.warn,
                bg: PALETTE.warnSoft,
                borderColor: PALETTE.warnBorder,
              }),
            ),
          )
          .when(isDemo(), (el) => el.child(chip({
            label: "DEMO DATA",
            color: PALETTE.warn,
            bg: PALETTE.warnSoft,
            borderColor: PALETTE.warnBorder,
          }))),
      )
      .child(
        div()
          .truncate()
          .text_size(SIZES.xs)
          .font_family(monoFont())
          .text_color(PALETTE.mono)
          .child(`${clock.day} · ${clock.hhmm}`),
      );

    if (narrow) {
      return v_flex()
        .id("topbar")
        .w_full()
        .flex_none()
        .gap(10)
        .child(
          h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap(10)
            .child(titleBlock)
            .child(h_flex().flex_none().items_center().gap(10).child(bellButton).child(avatar)),
        )
        .child(h_flex().w_full().items_center().child(rangeControl));
    }

    return h_flex()
      .id("topbar")
      .w_full()
      .flex_none()
      .items_center()
      .justify_between()
      .gap(16)
      .child(titleBlock)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .gap(10)
          .child(rangeControl)
          .child(bellButton)
          .child(avatar),
      );
  }

  renderScreen(live, narrow) {
    const t = monoTheme();
    const onNavigate = (screen, cx) => this.selectScreen(screen, cx);
    const sharedCtx = { t, data: dataModule, ui: uiModule, narrow };
    switch (this.currentScreen()) {
      case "approvals":
        return renderApprovals({
          ui: uiModule,
          palette,
          jump,
          maskHost,
          maskPath,
          agentsList: live.agentsList,
          spacesList: live.spacesList,
          blockedSinceMap: live.blockedSince ?? this.blockedSince,
          confirming: live.demo ? null : this.confirmingApproval,
          sendingAddress: live.demo ? null : this.sendingApproval,
          actionError: live.demo ? null : this.approvalError,
          onSetConfirm: (val, cx) => {
            this.confirmingApproval = val;
            cx.notify();
          },
          onClearConfirm: (cx) => {
            this.confirmingApproval = null;
            cx.notify();
          },
          onSetSending: (addr, cx) => {
            this.sendingApproval = addr;
            cx.notify();
          },
          onSetError: (msg, cx) => {
            this.approvalError = msg;
            cx.notify();
          },
        });
      case "agents":
        return renderAgents({
          data: dataModule,
          ui: uiModule,
          palette,
          jump,
          maskHost,
          maskPath,
          prices: PRICES,
          catalog: live.catalog ?? this.catalog,
          activeRange: shared(RANGE_KEY),
          agentsTab: this.currentAgentsTab(),
          onAgentsTab: (nextTab, cx) => {
            if (AGENTS_TABS.includes(nextTab)) {
              this.setAgentsTab(nextTab);
              cx.notify();
            }
          },
          machineFilter: this.agentsMachineFilter,
          onMachineFilter: (nextMachine, cx) => {
            this.agentsMachineFilter = nextMachine;
            cx.notify();
          },
          healthChecks: live.demo ? {} : this.healthChecks,
          onRunHealth: (targets, cx) => this.runAgentHealthChecks(targets, cx),
          collectEntries: live.collectEntries,
          machinesList: live.machinesList,
          spacesList: live.spacesList,
          agentsList: live.agentsList,
          terminalsList: live.terminalsList,
          panesList: live.panesList,
          narrow,
          embeddedPanel: this.embeddedPanel,
        });
      case "images":
        return renderImages({
          ui: uiModule,
          palette,
          snapshot: imagesSnapshot(),
          now: dashboardNow(),
          streaming: isStreaming(),
          focusTerminal: live.focusedInfo?.terminal ?? null,
          scope: this.imagesScope,
          onScope: (scope, cx) => {
            this.imagesScope = scope;
            this.imagesLimit = PAGE_SIZE;
            cx.notify();
          },
          gridWidth: this.imagesWidth ?? null,
          onGridWidth: (size, sizeCx) => {
            const width = Math.round(size.width / this.viewerZoom());
            if (this.imagesWidth === width) return;
            this.imagesWidth = width;
            sizeCx.notify();
          },
          limit: this.imagesLimit,
          onShowMore: (cx) => {
            this.imagesLimit += PAGE_SIZE;
            cx.notify();
          },
          compare: this.imagesCompare,
          onToggleCompare: (id, cx) => {
            this.imagesCompare = toggleCompare(this.imagesCompare, id);
            cx.notify();
          },
          onClearCompare: (cx) => {
            this.imagesCompare = [];
            cx.notify();
          },
          onOpen: (id) => this.openImageViewer({ id }),
          onSideBySide: () => {
            if (this.imagesCompare.length === 2) this.openImageViewer({ compare: this.imagesCompare });
          },
          agentsList: live.agentsList,
          terminalsList: live.terminalsList,
        });
      case "machines": {
        const selectionKey = live.demo ? DEMO_MACHINE_KEY : MACHINE_KEY;
        const localSelection = live.demo ? this.selectedDemoMachine ?? "build-server" : this.selectedMachine;
        return renderMachines({
          ...sharedCtx,
          palette,
          jump,
          maskHost,
          maskIp,
          maskTailnet,
          maskPath,
          maskContainer,
          limits: live.limits,
          collectEntries: live.collectEntries,
          localEntry: live.localEntry,
          selectedMachine: (this.part ? shared(selectionKey) : null) ?? localSelection,
          onSelectMachine: (key, cx) => {
            if (live.demo) this.selectedDemoMachine = key;
            else this.selectedMachine = key;
            this.dockerLogError = null;
            if (this.part) setShared(selectionKey, key);
            cx.notify();
          },
          pingHistory: live.pingHistory ?? this.pingHistory,
          machinesList: live.machinesList,
          spacesList: live.spacesList,
          agentsList: live.agentsList,
          terminalsList: live.terminalsList,
          streaming: isStreaming(),
          dockerLogError: live.demo ? null : this.dockerLogError,
          onOpenContainerLogs: (machine, container, containerKey, clickCx) =>
            this.openContainerLogs(machine, container, live.spacesList, containerKey, clickCx),
        });
      }
      case "spaces":
        return renderSpaces({
          ...sharedCtx,
          palette,
          jump,
          maskHost,
          maskPath,
          collectEntries: live.collectEntries,
          localEntry: live.localEntry,
          spacesList: live.spacesList,
          agentsList: live.agentsList,
          terminalsList: live.terminalsList,
          panesList: live.panesList,
          selectedSpace: this.selectedSpace,
          onSelectSpace: (id, clickCx) => {
            this.selectedSpace = id;
            const sp = dashboardSpaces()?.find((s) => s.id === id);
            if (sp) this.ensureSpaceCommits(sp, clickCx);
            clickCx.notify();
          },
          spaceCommits: live.commits ?? this.spaceCommits,
          onRefreshCommits: (sp, clickCx) => {
            if (sp) this.ensureSpaceCommits(sp, clickCx, { force: true });
            clickCx.notify();
          },
          blockedSinceMap: live.blockedSince ?? this.blockedSince,
          confirmingTabClose: live.demo ? null : this.confirmingTabClose,
          onSetConfirmTabClose: (val, clickCx) => {
            this.confirmingTabClose = val;
            clickCx.notify();
          },
          onClearConfirmTabClose: (clickCx) => {
            this.confirmingTabClose = null;
            clickCx.notify();
          },
          onCreateSpace: (clickCx) => this.createSpaceFromUi("list", clickCx),
          onCreateTerminal: (spaceId, clickCx) =>
            this.createTerminalFromUi(spaceId, spaceId ? "hero" : "list", clickCx),
          onCloseTab: (tabId, clickCx) => this.closeTabFromSpaces(tabId, clickCx),
          spacesError: live.demo ? null : this.spacesError,
        });
      case "ports":
        return renderPorts({
          data: dataModule,
          ui: uiModule,
          palette,
          jump,
          maskHost,
          maskIp,
          maskPath,
          collectEntries: live.collectEntries,
          localEntry: live.localEntry,
          machinesList: live.machinesList,
          spacesList: live.spacesList,
          accessFilter: this.portsAccessFilter,
          onAccessFilter: (next, cx) => {
            this.portsAccessFilter = next;
            cx.notify();
          },
          machineFilter: this.portsMachineFilter,
          onMachineFilter: (next, cx) => {
            this.portsMachineFilter = next;
            this.portsMachineMenuOpen = false;
            cx.notify();
          },
          machineMenuOpen: this.portsMachineMenuOpen,
          onToggleMachineMenu: (cx) => {
            this.portsMachineMenuOpen = !this.portsMachineMenuOpen;
            cx.notify();
          },
          collapsedMachines: this.portsCollapsed,
          onToggleCollapse: (key, cx) => {
            if (this.portsCollapsed.has(key)) {
              this.portsCollapsed.delete(key);
            } else {
              this.portsCollapsed.add(key);
            }
            cx.notify();
          },
          narrow,
        });
      case "overview":
      default:
        return renderOverview({
          ...sharedCtx,
          palette,
          jump,
          maskHost,
          maskPath,
          activeRange: shared(RANGE_KEY),
          collectEntries: live.collectEntries,
          localEntry: live.localEntry,
          machinesList: live.machinesList,
          spacesList: live.spacesList,
          agentsList: live.agentsList,
          terminalsList: live.terminalsList,
          panesList: live.panesList,
          blockedSinceMap: live.blockedSince ?? this.blockedSince,
          onNavigate,
        });
    }
  }

  render(cx) {
    if (this.gotoMode) {
      return h_flex()
        .id("root-goto")
        .size_full()
        .items_center()
        .justify_center()
        .bg(PALETTE.bg)
        .font_family(monoFont())
        .text_size(SIZES.sm)
        .text_color(PALETTE.text)
        .child(`Redirected to: ${this.gotoTarget}`);
    }

    if (this.part === "image-viewer") return this.renderViewer(cx);
    const live = readDashboard();
    if (this.part === "status") return renderStatus(live);
    this.ensureImages(cx);
    const { spacesList, agentsList, panesList, collectEntries, localEntry } = live;
    if (!live.demo) {
      this.trackBlockedSince(agentsList);
      this.recordPingSamples(collectEntries);
    }
    if (this.part === "content" || this.part === null) this.ensureCatalog(cx);
    if ((this.part === "content" || this.part === null) && this.currentScreen() === "spaces") {
      this.ensureSelectedSpaceCommits(spacesList, cx);
    }

    const summary = buildShellSummary({ ...live, now: dashboardNow() });

    if (!live.demo && this.confirmingTabClose) {
      const stillOpen = (spacesList ?? []).some((sp) =>
        (sp?.tabs ?? []).some((t) => t && t.id === this.confirmingTabClose.tabId),
      );
      if (!stillOpen) this.confirmingTabClose = null;
    }

    const narrow = this.embeddedPanel || (this.width !== null && this.width < 900);
    const navData = { spacesList, panesList, collectEntries, focusedInfo: live.focusedInfo };
    const trackSize = (size, sizeCx) => {
      const width = Math.round(size.width);
      if (this.width !== width || this.height !== size.height) {
        this.width = width;
        this.height = size.height;
        sizeCx.notify();
      }
    };

    if (this.part === "nav") {
      return v_flex()
        .id("root-nav")
        .size_full()
        .min_h(0)
        .font_family(textFont())
        .bg(PALETTE.surface)
        .text_color(PALETTE.text)
        .on_size_change(trackSize)
        .child(this.renderNav(summary, this.width !== null && this.width < 160, navData));
    }

    if (this.part === "aside") {
      return renderAside({
        ui: uiModule,
        palette,
        jump,
        maskHost,
        maskPath,
        streaming: isStreaming(),
        collectEntries,
        localEntry,
        spacesList,
        agentsList,
        focusedInfo: live.focusedInfo,
        images: imagesSnapshot(),
        terminalsList: live.terminalsList,
        now: dashboardNow(),
        onOpenImage: (id) => this.openImageViewer({ id }),
        onAllImages: (clickCx) => this.selectScreen("images", clickCx),
        blockedSinceMap: live.blockedSince ?? this.blockedSince,
        confirming: live.demo ? null : this.confirmingApproval,
        sendingAddress: live.demo ? null : this.sendingApproval,
        actionError: live.demo ? null : this.approvalError,
        onSetConfirm: (val, clickCx) => {
          this.confirmingApproval = val;
          clickCx.notify();
        },
        onClearConfirm: (clickCx) => {
          this.confirmingApproval = null;
          clickCx.notify();
        },
        onSetSending: (addr, clickCx) => {
          this.sendingApproval = addr;
          clickCx.notify();
        },
        onSetError: (msg, clickCx) => {
          this.approvalError = msg;
          clickCx.notify();
        },
      });
    }

    return h_flex()
      .id("root")
      .size_full()
      .min_h(0)
      .font_family(textFont())
      .bg(PALETTE.bg)
      .text_color(PALETTE.text)
      .on_size_change(trackSize)
      .when(this.part !== "content", (el) =>
        el.child(this.renderNav(summary, narrow, navData)),
      )
      .child(
        v_flex()
          .id("content-wrap")
          .flex_1()
          .min_w(0)
          .h_full()
          .min_h(0)
          .bg(PALETTE.bg)
          .px(narrow ? 16 : 20)
          .pt(14)
          .pb(14)
          .gap(14)
          .child(this.renderTopBar(summary, narrow))
          .child(
            v_flex()
              .id(`screen-${this.currentScreen()}`)
              .flex_1()
              .w_full()
              .min_h(0)
              .overflow_y_scrollbar()
              .gap(16)
              .child(this.renderScreen(live, narrow)),
          ),
      );
  }
}

function renderStatus(live) {
  const t = theme();
  const space = live.spacesList?.find((item) => item.active);
  const list = live.agentsList ?? [];
  const needs = list.filter((agent) => agent.status === "blocked").length;
  const rows = [
    space?.machine ? maskHost(space.machine) : "This computer",
    space?.branch ? maskBranch(space.branch) : null,
    dataModule.countLabel(list.length, "agent"),
    needs ? needs + " need attention" : null,
  ].filter(Boolean);
  const binding = live.demo ? null : keys().find((key) => key.section === "global" && key.action === "app.palette");
  return h_flex().size_full().px(14).gap(16).items_center()
    .bg(t.chrome).border_t(1).border_color(t.border).text_size(SIZES.xs).text_color(t.muted)
    .child(div().flex_1().min_w(0).truncate().child(rows.join(" · ")))
    .when(!live.demo, (el) => el.child(div().id("status-palette").cursor_pointer()
      .on_click(() => { if (!isDemo()) run("app.palette"); })
      .child(binding ? binding.keys + " · Commands" : "Commands")));
}

function viewportHeight() {
  try {
    return window.viewport_size().height;
  } catch {
    return null;
  }
}

function trafficLightsOverNav() {
  try {
    const w = hostWindow();
    return w?.platform === "macos" && w.titlebar === "none" && !w.fullscreen;
  } catch {
    return false;
  }
}
