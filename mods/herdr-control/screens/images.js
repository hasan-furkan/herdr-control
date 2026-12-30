// Screen 8: Images — pictures pasted into terminals and pictures agents viewed, as a thumbnail grid.

import { div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { maskError, maskTitle } from "../mask.js";
import {
  HIDDEN_LINE,
  PAGE_SIZE,
  compareItems,
  displayName,
  gridColumns,
  groupByTerminal,
  imageKey,
  imagePath,
  imagesFor,
  isRemoteTerminal,
  pluginEmptyState,
  pluginHint,
  sectionLimits,
  sizeLabel,
  splitByKind,
  terminalLabel,
  timeLabel,
} from "../images.js";

const MIN_CARD = 188;
const GAP = 10;
const ASPECT = 10 / 16;

export const KIND_LABELS = { pasted: "Pasted", viewed: "Viewed" };

/** A box with the picture inside (contain). `w` null fills the width. Streaming mode shows a placeholder. */
export function pictureBox({ ui, palette, item, w, h, streaming, field = "thumb", bg = null, radius = null }) {
  const { PALETTE, RADII } = palette;
  const path = streaming ? null : imagePath(item, field);
  const fill = w === null || w === undefined;
  return div()
    .when(fill, (el) => el.w_full())
    .when(!fill, (el) => el.w(w))
    .h(h)
    .flex_none()
    .overflow_hidden()
    .rounded(radius ?? RADII.chip)
    .bg(bg ?? PALETTE.raised)
    .flex()
    .items_center()
    .justify_center()
    .child(path
      ? (fill ? image(path).w_full().h(h) : image(path).w(w).h(h))
      : ui.iconOf("images", Math.max(14, Math.min(28, Math.floor(h / 3))), PALETTE.muted));
}

function imageCard({ ui, palette, item, now, streaming, selected, cardW, onOpen, onToggleCompare }) {
  const { PALETTE, SIZES, RADII, monoFont } = palette;
  const name = streaming ? "image" : displayName(item);
  const picH = Math.round((cardW - 18) * ASPECT);
  const picture = pictureBox({ ui, palette, item, w: cardW - 18, h: picH, streaming });
  const line = (text, mono = false) =>
    div().w_full().text_size(SIZES.xs).text_color(PALETTE.muted).when(mono, (el) => el.font_family(monoFont())).child(text);
  return v_flex()
    .id(`image-card-${imageKey(item)}`)
    .w(cardW)
    .flex_none()
    .p(8)
    .gap(5)
    .rounded(RADII.inner)
    .bg(selected ? PALETTE.accentSoft : PALETTE.surface)
    .border(1)
    .border_color(selected ? PALETTE.accentBorder : PALETTE.line)
    .child(
      streaming
        ? picture
        : div()
          .id(`image-open-${imageKey(item)}`)
          .cursor_pointer()
          .role("button")
          .accessibility_label("Open image")
          .on_click((_e, cx) => onOpen(imageKey(item), cx))
          .child(picture),
    )
    .child(div().w_full().truncate().text_size(SIZES.xs).font_semibold().text_color(PALETTE.text).tooltip(name).child(name))
    .child(line(timeLabel(item.at, now), true))
    .child(
      h_flex()
        .w_full()
        .items_center()
        .justify_between()
        .gap(6)
        .child(div().flex_none().font_family(monoFont()).text_size(SIZES.xs).text_color(PALETTE.muted).child(sizeLabel(item.w, item.h)))
        .when(!streaming, (el) =>
          el.child(
            ui.chip({
              id: `image-compare-${imageKey(item)}`,
              label: "Compare",
              active: selected,
              h: 22,
              px: 7,
              onClick: (_e, cx) => onToggleCompare(imageKey(item), cx),
            }),
          )),
    );
}

function hero({ ui, palette, item, count, scopeNote, now, streaming, terminalName, onOpen }) {
  const { PALETTE, SIZES, RADII, monoFont } = palette;
  if (!item) {
    return ui.heroCard({
      id: "images-hero",
      padding: 20,
      gap: 10,
      children: [
        div().text_size(SIZES.xs).font_bold().text_color(PALETTE.heroMuted).child("IMAGES"),
        h_flex()
          .items_baseline()
          .gap(10)
          .child(div().text_size(SIZES.stat).font_bold().font_family(monoFont()).text_color(PALETTE.heroText).child("0"))
          .child(div().text_size(SIZES.md).font_semibold().text_color(PALETTE.heroMuted).child("No images yet")),
      ],
    });
  }
  const name = streaming ? "Image" : displayName(item);
  return ui.heroCard({
    id: "images-hero",
    padding: 16,
    gap: 14,
    children: [
      h_flex()
        .w_full()
        .gap(16)
        .items_center()
        .child(
          pictureBox({
            ui, palette, item, w: 260, h: 156, streaming, field: "thumb", bg: PALETTE.transparent, radius: RADII.inner,
          }),
        )
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(6)
            .child(div().text_size(SIZES.xs).font_bold().text_color(PALETTE.heroMuted).child(`LATEST IMAGE · ${scopeNote}`))
            .child(div().w_full().truncate().text_size(SIZES.lg).font_bold().text_color(PALETTE.heroText).child(name))
            .child(
              div().w_full().truncate().font_family(monoFont()).text_size(SIZES.xs).text_color(PALETTE.heroMuted)
                .child(`${KIND_LABELS[item.kind]} · ${timeLabel(item.at, now)} · ${sizeLabel(item.w, item.h)}`),
            )
            .child(div().w_full().truncate().text_size(SIZES.xs).text_color(PALETTE.heroMuted).child(terminalName))
            .child(
              h_flex()
                .items_center()
                .gap(12)
                .when(!streaming, (el) =>
                  el.child(
                    h_flex()
                      .id("images-hero-open")
                      .h(28)
                      .px(12)
                      .rounded(RADII.chip)
                      .bg(PALETTE.heroText)
                      .items_center()
                      .cursor_pointer()
                      .role("button")
                      .text_size(SIZES.xs)
                      .font_bold()
                      .text_color(PALETTE.heroBg)
                      .on_click((_e, cx) => onOpen(imageKey(item), cx))
                      .child("Open"),
                  ))
                .child(div().text_size(SIZES.xs).text_color(PALETTE.heroMuted).child(`${count} shown`)),
            ),
        ),
    ],
  });
}

function infoLine({ palette, text, tone = "muted", id = null, tooltip = null }) {
  const { PALETTE, SIZES, RADII } = palette;
  const warn = tone === "warn";
  return div()
    .when(Boolean(id), (el) => el.id(id))
    .when(Boolean(tooltip), (el) => el.tooltip(tooltip))
    .w_full()
    .px(10)
    .py(7)
    .rounded(RADII.chip)
    .bg(warn ? PALETTE.warnSoft : PALETTE.rowBg)
    .border(1)
    .border_color(warn ? PALETTE.warnBorder : PALETTE.line)
    .text_size(SIZES.xs)
    .font_semibold()
    .text_color(warn ? PALETTE.warn : PALETTE.muted)
    .child(text);
}

export function renderImages({
  ui,
  palette,
  snapshot,
  now = new Date(),
  streaming,
  focusTerminal,
  scope,
  onScope,
  limit = PAGE_SIZE,
  onShowMore,
  compare = [],
  onToggleCompare,
  onClearCompare,
  onOpen,
  onSideBySide,
  agentsList,
  terminalsList,
  gridWidth = null,
  onGridWidth = null,
}) {
  const { PALETTE, SIZES, RADII, monoFont } = palette;
  const all = snapshot?.items ?? [];
  const mine = imagesFor(all, focusTerminal);
  const wantTerminal = scope === "terminal";
  const fellBack = wantTerminal && mine.length === 0 && all.length > 0;
  const single = wantTerminal && !fellBack;
  const shown = single ? mine : all;
  const { pasted, viewed } = splitByKind(shown);
  const caps = sectionLimits(pasted.length, viewed.length, limit);
  const hidden = pasted.length - caps.pasted + (viewed.length - caps.viewed);
  const chosen = compareItems(all, compare);
  const label = (address) => maskTitle(terminalLabel(address, { agentsList, terminalsList }));
  const remote = Boolean(focusTerminal) && isRemoteTerminal(focusTerminal) && mine.length === 0;
  const ready = chosen.length === 2;
  const names = chosen.map((item) => (streaming ? "image" : displayName(item)));
  const columns = gridColumns(gridWidth ?? 0, MIN_CARD, GAP);
  const cardW = gridWidth ? columns.card : MIN_CARD;

  const scopeRow = h_flex()
    .w_full()
    .items_center()
    .justify_between()
    .gap(10)
    .child(
      h_flex()
        .items_center()
        .gap(6)
        .child(ui.chip({ id: "images-scope-terminal", label: "This terminal", active: wantTerminal, onClick: (_e, cx) => onScope("terminal", cx) }))
        .child(ui.chip({ id: "images-scope-all", label: "All terminals", active: !wantTerminal, onClick: (_e, cx) => onScope("all", cx) })),
    )
    .child(
      // Fixed height: picking a picture to compare never moves the cards below.
      h_flex()
        .flex_1()
        .min_w(0)
        .h(28)
        .items_center()
        .justify_end()
        .gap(8)
        .when(chosen.length === 0, (el) =>
          el.child(
            div().flex_none().font_family(monoFont()).text_size(SIZES.xs).text_color(PALETTE.muted)
              .child(`${shown.length} of ${all.length} images`),
          ))
        .when(chosen.length > 0, (el) =>
          el
            .child(
              div().id("images-compare-names").flex_1().min_w(0).truncate().text_size(SIZES.xs).text_color(PALETTE.text).text_right()
                .child(ready
                  ? `${names[0]}  ⟷  ${names[1]}`
                  : `${names[0] ?? "—"} · pick one more`),
            )
            .child(
              ui.chip({
                id: "images-compare-go",
                label: "Side by side",
                active: ready,
                color: ready ? null : PALETTE.muted,
                onClick: ready ? (_e, cx) => onSideBySide(cx) : null,
              }),
            )
            .child(ui.chip({ id: "images-compare-clear", label: "Clear", onClick: (_e, cx) => onClearCompare(cx) }))),
    );

  const notes = [];
  if (streaming) notes.push(infoLine({ palette, text: HIDDEN_LINE, tone: "warn", id: "images-hidden" }));
  if (fellBack) {
    notes.push(infoLine({
      palette,
      id: "images-fallback",
      text: focusTerminal
        ? "This terminal has no images yet. Showing images from all terminals."
        : "No terminal is focused. Showing images from all terminals.",
    }));
  }
  if (remote) {
    notes.push(infoLine({
      palette,
      id: "images-remote",
      text: "This terminal runs on another machine. Only images on this computer are shown.",
    }));
  }
  const hint = pluginHint({ terminal: focusTerminal, items: all, agentsList, terminalsList, streaming, plugin: snapshot?.plugin });
  if (hint) {
    notes.push(infoLine({
      palette,
      id: "images-plugin-hint",
      // Nothing to show and the reason is known: say it in full, as a warning.
      text: mine.length === 0 ? pluginEmptyState(hint).description : hint,
      tone: snapshot?.plugin === "missing" ? "warn" : "muted",
    }));
  }
  if (snapshot?.error) {
    notes.push(infoLine({ palette, id: "images-error", tone: "warn", text: "Image list may be out of date", tooltip: maskError(snapshot.error) }));
  }

  const grid = (items) =>
    h_flex().w_full().flex_wrap().gap(GAP).children(
      items.map((item) => imageCard({
        ui, palette, item, now, streaming, cardW, selected: compare.includes(imageKey(item)), onOpen, onToggleCompare,
      })),
    );

  const groups = (items) => {
    if (single) return grid(items);
    return v_flex().w_full().gap(14).children(
      groupByTerminal(items).map(({ terminal, items: group }) =>
        v_flex()
          .id(`images-group-${terminal ?? "none"}`)
          .w_full()
          .gap(8)
          .child(
            h_flex()
              .w_full()
              .items_center()
              .gap(8)
              .child(div().min_w(0).truncate().text_size(SIZES.xs).font_bold().text_color(PALETTE.text).child(label(terminal)))
              .child(
                div().flex_none().px(6).py(1).rounded(RADII.chip).bg(PALETTE.rowBg).border(1).border_color(PALETTE.line)
                  .font_family(monoFont()).text_size(SIZES.xs).text_color(PALETTE.mono)
                  .child(String(group.length)),
              ),
          )
          .child(grid(group)),
      ),
    );
  };

  const section = ({ id, title, list, cap, emptyTitle, emptyDescription }) =>
    v_flex()
      .id(id)
      .w_full()
      .gap(10)
      .child(ui.sectionHeader({ title, count: list.length }))
      .child(list.length === 0
        ? ui.emptyState({ icon: "images", title: emptyTitle, description: emptyDescription })
        : groups(list.slice(0, cap)));

  const newest = shown[0] ?? null;
  const pastedHint =
    "Images pasted into Claude Code appear here when the prompt is sent. This needs the herdr-images plugin; run /reload-plugins in open Claude sessions after installing. Images Herdr stores for a terminal appear without it.";

  return v_flex()
    .w_full()
    .gap(16)
    .on_size_change((size, cx) => onGridWidth?.(size, cx))
    .child(hero({
      ui,
      palette,
      item: newest,
      count: shown.length,
      scopeNote: single ? "THIS TERMINAL" : "ALL TERMINALS",
      now,
      streaming,
      terminalName: newest ? label(newest.terminal) : "",
      onOpen,
    }))
    .child(scopeRow)
    .children(notes)
    .child(section({
      id: "images-pasted",
      title: "Pasted",
      list: pasted,
      cap: caps.pasted,
      emptyTitle: "No pasted images",
      emptyDescription: pastedHint,
    }))
    .child(section({
      id: "images-viewed",
      title: "Viewed by the agent",
      list: viewed,
      cap: caps.viewed,
      emptyTitle: "No viewed images",
      emptyDescription:
        "Images an agent opens are recorded by the optional Claude Code plugin herdr-images. See the README to install it, then run /reload-plugins in open Claude sessions.",
    }))
    .when(hidden > 0, (el) =>
      el.child(
        h_flex().w_full().justify_center().child(
          ui.chip({
            id: "images-show-more",
            label: `Show more (${hidden} hidden)`,
            h: 28,
            px: 14,
            onClick: (_e, cx) => onShowMore(cx),
          }),
        ),
      ));
}
