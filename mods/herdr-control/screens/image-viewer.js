// Image viewer overlay (part === "image-viewer"): one picture or two side by side, inside Herdr.

import { div, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { maskPath } from "../mask.js";
import {
  HIDDEN_LINE,
  compareItems,
  displayName,
  fitBox,
  imageKey,
  imagePath,
  imagesFor,
  pickFile,
  sideBySide,
  sizeLabel,
  timeLabel,
} from "../images.js";
import { KIND_LABELS } from "./images.js";

const AREA_PAD = 10;
const CAPTION_H = 44;
const PAIR_GAP = 16;

function pic({ palette, item, w, h, zoom, streaming }) {
  const { PALETTE } = palette;
  const path = streaming ? null : imagePath(item, pickFile(item, w, h, zoom));
  return div()
    .w(w)
    .h(h)
    .flex_none()
    .when(Boolean(path), (el) => el.child(image(path).w(w).h(h)))
    .when(!path, (el) => el.bg(PALETTE.track));
}

function note({ palette, text }) {
  const { PALETTE, SIZES } = palette;
  return v_flex().size_full().items_center().justify_center().gap(6).child(
    div().text_size(SIZES.md).font_semibold().text_color(PALETTE.muted).text_center().child(text),
  );
}

export function renderImageViewer({
  ui,
  palette,
  snapshot,
  now = new Date(),
  streaming,
  id,
  compare,
  mode,
  zoom = 1,
  area,
  focus,
  onArea,
  onMode,
  onStep,
  onSwap,
  onSingle,
  onClose,
  onKey,
}) {
  const { PALETTE, SIZES, RADII, monoFont, textFont } = palette;
  const all = snapshot?.items ?? [];
  const pair = compare ? compareItems(all, compare) : [];
  const comparing = Boolean(compare) && pair.length === 2;
  const item = comparing ? null : all.find((entry) => imageKey(entry) === id) ?? null;
  const list = item ? (item.terminal ? imagesFor(all, item.terminal) : [item]) : [];
  const at = item ? list.findIndex((entry) => imageKey(entry) === imageKey(item)) : -1;

  const areaW = Math.max(0, (area?.w ?? 0) - 2 * AREA_PAD);
  const areaH = Math.max(0, (area?.h ?? 0) - 2 * AREA_PAD);
  const measured = areaW > 0 && areaH > 0;

  const button = (key, label, onClick, { active = false, enabled = true } = {}) =>
    ui.chip({
      id: `viewer-${key}`,
      label,
      h: 28,
      px: 11,
      active,
      color: enabled ? null : PALETTE.offline,
      onClick: enabled ? (_e, cx) => onClick(cx) : null,
    });

  const title = comparing ? "Side by side" : item ? (streaming ? "Image" : displayName(item)) : "Image";
  const meta = comparing
    ? "Same height, widths from their shapes"
    : item
      ? `${KIND_LABELS[item.kind]} · ${timeLabel(item.at, now)} · ${sizeLabel(item.w, item.h)}`
      : "";

  const controls = h_flex().flex_none().items_center().gap(6);
  if (comparing) {
    controls.child(button("swap", "Swap", onSwap)).child(button("single", "Single view", onSingle));
  } else if (item) {
    controls
      .child(button("fit", "Fit", (cx) => onMode("fit", cx), { active: mode === "fit" }))
      .child(button("actual", "100%", (cx) => onMode("actual", cx), { active: mode === "actual" }))
      .child(button("prev", "‹ Previous", (cx) => onStep(-1, cx), { enabled: at > 0 }))
      .child(button("next", "Next ›", (cx) => onStep(1, cx), { enabled: at >= 0 && at < list.length - 1 }));
  }
  controls.child(button("close", "Close", (cx) => onClose(cx)));

  let body;
  if (!comparing && !item) {
    body = note({ palette, text: "This image is no longer available." });
  } else if (streaming) {
    body = note({ palette, text: HIDDEN_LINE });
  } else if (!measured) {
    body = div().size_full();
  } else if (comparing) {
    const [a, b] = pair;
    const zoomed = (value) => value / zoom;
    const size = sideBySide(
      { w: zoomed(a.w), h: zoomed(a.h) },
      { w: zoomed(b.w), h: zoomed(b.h) },
      areaW,
      areaH,
      { gap: PAIR_GAP, captionH: CAPTION_H },
    );
    const column = (entry, w) =>
      v_flex()
        .w(Math.max(w, 120))
        .flex_none()
        .items_center()
        .gap(6)
        .child(pic({ palette, item: entry, w, h: size.h, zoom, streaming }))
        .child(
          v_flex()
            .w_full()
            .items_center()
            .child(div().max_w("100%").truncate().text_size(SIZES.xs).font_semibold().text_color(PALETTE.text).child(displayName(entry)))
            .child(
              div().font_family(monoFont()).text_size(SIZES.xs).text_color(PALETTE.muted)
                .child(`${sizeLabel(entry.w, entry.h)} · ${timeLabel(entry.at, now)}`),
            ),
        );
    body = h_flex().size_full().items_center().justify_center().gap(PAIR_GAP)
      .child(column(a, size.wA))
      .child(column(b, size.wB));
  } else if (mode === "actual") {
    const w = Math.max(1, Math.round(item.w / zoom));
    const h = Math.max(1, Math.round(item.h / zoom));
    // overflow_scroll() scrolls both axes (the kit's overflow_scrollbar() ignores the vertical wheel);
    // the inner box has an explicit size so it is never shrunk, and the bar is placed on top.
    const scrollId = `viewer-scroll-${imageKey(item)}`;
    body = div()
      .relative()
      .size_full()
      .child(
        div()
          .id(scrollId)
          .size_full()
          .overflow_scroll()
          .child(
            div().id("viewer-scroll-inner").w(Math.max(areaW, w)).h(Math.max(areaH, h)).flex_none().flex().items_center().justify_center()
              .child(pic({ palette, item: { ...item, view: item.full }, w, h, zoom, streaming })),
          ),
      )
      .child(Scrollbar.new(scrollId).absolute().inset_0());
  } else {
    const box = fitBox(item.w / zoom, item.h / zoom, areaW, areaH, 1);
    body = h_flex().size_full().items_center().justify_center()
      .child(pic({ palette, item, w: box.w, h: box.h, zoom, streaming }));
  }

  return v_flex()
    .id("image-viewer")
    .size_full()
    .min_h(0)
    .p(14)
    .gap(10)
    .rounded(RADII.card)
    .bg(PALETTE.surface)
    .border(1)
    .border_color(PALETTE.lineStrong)
    .overflow_hidden()
    .font_family(textFont())
    .text_color(PALETTE.text)
    .track_focus(focus)
    .on_key_down((event, cx) => onKey(event, cx))
    .child(
      h_flex()
        .w_full()
        .flex_none()
        .items_center()
        .justify_between()
        .gap(12)
        .child(
          v_flex()
            .flex_1()
            .min_w(0)
            .gap(2)
            .child(div().w_full().truncate().text_size(SIZES.lg).font_bold().text_color(PALETTE.text).child(title))
            .child(
              div().w_full().truncate().font_family(monoFont()).text_size(SIZES.xs).text_color(PALETTE.muted)
                .child(!comparing && item && at >= 0 ? `${meta} · ${at + 1} of ${list.length}` : meta),
            ),
        )
        .child(controls),
    )
    .child(
      div()
        .id("viewer-area")
        .flex_1()
        .min_h(0)
        .w_full()
        .p(AREA_PAD)
        .rounded(RADII.inner)
        .bg(PALETTE.raised)
        .overflow_hidden()
        .on_size_change((size, cx) => onArea(size, cx))
        .child(body),
    )
    .when(!comparing && Boolean(item), (el) =>
      el.child(
        div().w_full().flex_none().truncate().font_family(monoFont()).text_size(SIZES.xs).text_color(PALETTE.muted)
          .child(streaming ? "Path hidden in streaming mode" : maskPath(item.path)),
      ));
}
