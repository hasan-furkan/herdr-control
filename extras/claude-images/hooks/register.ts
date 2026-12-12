import type { Register } from "claude-code";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp)$/i;
const TERMINAL = /^[A-Za-z0-9._-]{1,64}$/;

type Env = { get(name: string): Promise<string | undefined> };

// Same folder the collector uses: %LOCALAPPDATA%\herdr-control on Windows,
// ~/.cache/herdr-control elsewhere.
async function eventDir($: { env: Env }) {
  const local = await $.env.get("LOCALAPPDATA");
  if (local) return `${local.replace(/\\/g, "/").replace(/\/+$/, "")}/herdr-control/image-events`;
  const home = (await $.env.get("HOME")) ?? (await $.env.get("USERPROFILE"));
  if (!home) return undefined;
  return `${home.replace(/\\/g, "/").replace(/\/+$/, "")}/.cache/herdr-control/image-events`;
}

function randomPart() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

const HERDR_PASTE = /^herdr-paste-\d+\./i;
const MEDIA_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
// A prompt waits at most this long for its pictures to be read.
const READ_CAP_MS = 1500;
// 16 slices of up to 4 MiB: more is not a screenshot.
const MAX_SLICES = 16;

type Picture = { ext: string; base64: string; name?: string };

type Media = {
  base64?: string;
  mediaType?: string;
  next?: number;
  unreadable?: string;
  deny?: string;
};

// Reads one attached picture, slice by slice; undefined when it is unreadable.
async function readPicture(
  $: { prompt: { media(a: { id: string; offset?: number }): Promise<Media> } },
  id: string,
): Promise<Omit<Picture, "name"> | undefined> {
  let base64 = "";
  let ext: string | undefined;
  let offset: number | undefined;
  for (let i = 0; i < MAX_SLICES; i++) {
    const m = await $.prompt.media(offset === undefined ? { id } : { id, offset });
    if (m.unreadable !== undefined || m.deny !== undefined || typeof m.base64 !== "string") return undefined;
    ext = MEDIA_EXT[String(m.mediaType).toLowerCase()];
    if (!ext) return undefined;
    base64 += m.base64;
    if (m.next === undefined) return { ext, base64 };
    offset = m.next;
  }
  return undefined;
}

// A picture pasted straight into Claude Code (it reads the clipboard itself)
// leaves no file Herdr could see, so the prompt's own copy is saved. Herdr's
// own pastes are skipped: the panel already finds those files.
// Exported so the tests can run it with a fake `$` (the kit has no media).
export async function onPrompt($: any, e: any, next: (e: any) => Promise<any>) {
  const found: Picture[] = [];
  let dir: string | undefined;
  let terminal: string | undefined;
  try {
    const wanted = (e.attachments ?? []).filter(
      (a: any) => a.type === "image" && typeof a.id === "string" && !HERDR_PASTE.test(a.filename ?? ""),
    );
    terminal = wanted.length ? await $.env.get("HC_TERMINAL_ID") : undefined;
    if (terminal && TERMINAL.test(terminal)) {
      dir = await eventDir($);
      if (dir) {
        const abort = new AbortController();
        const reads = (async () => {
          for (const a of wanted) {
            const p = await readPicture($, a.id as string).catch(() => undefined);
            if (p) found.push(a.filename ? { ...p, name: a.filename } : p);
          }
        })();
        const cap = $.clock.sleep(READ_CAP_MS, { signal: abort.signal }).catch(() => undefined);
        await Promise.race([reads.catch(() => undefined), cap]);
        abort.abort();
      }
    }
  } catch {
    // Best effort: the prompt goes on untouched.
  }
  if (dir && terminal && found.length) {
    const pictures = found.slice();
    void (async () => {
      try {
        const base = await $.clock.now();
        for (let i = 0; i < pictures.length; i++) {
          const p = pictures[i];
          const at = base + i;
          const id = `${at}-${randomPart()}`;
          const path = `${dir}/claude-paste-${id}.${p.ext}`;
          await $.fs.write(path, { base64: p.base64 });
          const event: Record<string, unknown> = { v: 1, at, terminal, path, kind: "pasted" };
          if (p.name) event.name = p.name;
          event.tool = "prompt";
          await $.fs.write(`${dir}/${id}.json`, JSON.stringify(event));
        }
      } catch {
        // Best effort: sending a prompt never fails because of this log.
      }
    })();
  }
  return next(e);
}

export const register: Register = (on) => {
  on("prompt.submit", onPrompt);

  on("tool.call", { tool: "Read" }, async ($, e, next) => {
    const result = await next(e);
    // Fire and forget: the tool result never waits for, or fails because of, the log.
    void (async () => {
      try {
        if (result.deny !== undefined || result.isError === true) return;
        const path = (e as { file_path?: unknown }).file_path;
        if (typeof path !== "string" || !IMAGE_EXT.test(path)) return;
        const terminal = await $.env.get("HC_TERMINAL_ID");
        if (!terminal || !TERMINAL.test(terminal)) return;
        const dir = await eventDir($);
        if (!dir) return;
        const at = await $.clock.now();
        await $.fs.write(
          `${dir}/${at}-${randomPart()}.json`,
          JSON.stringify({ v: 1, at, terminal, path, tool: "Read" }),
        );
      } catch {
        // Best effort: viewing an image never fails because of this log.
      }
    })();
    return result;
  });
};
