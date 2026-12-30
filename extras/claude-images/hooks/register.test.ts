import { expect, mock, test } from "claude-code/testing";
import { onPrompt } from "./register";

type Write = { path: string; text: string };

const OK = { result: { type: "text", file: { filePath: "x" } } } as never;

function setup(on: any, env: Record<string, string>) {
  mock.env(on, env);
  const clock = mock.clock(on, { now: 1_800_000_000_000 });
  const writes: Write[] = [];
  return { clock, writes };
}

test("an image read writes one event", async ($, on) => {
  const { clock, writes } = setup(on, { LOCALAPPDATA: "C:\\Cache", HC_TERMINAL_ID: "t5c2" });
  on("fs.write", (_, e) => {
    writes.push({ path: e.path.replace(/\\/g, "/"), text: e.text });
    return { value: undefined };
  });
  on("tool.call", { tool: "Read" }, () => OK);
  await $.tool.call({ tool: "Read", file_path: "C:/shots/a.PNG" });
  await clock.settle();
  expect(writes.length).toBe(1);
  // Off Windows the test kit puts its working folder in front of a drive path.
  expect(writes[0].path).toMatch(/(^|\/)C:\/Cache\/herdr-control\/image-events\/1800000000000-[0-9a-f]{8}\.json$/);
  expect(JSON.parse(writes[0].text)).toEqual({
    v: 1,
    at: 1_800_000_000_000,
    terminal: "t5c2",
    path: "C:/shots/a.PNG",
    tool: "Read",
  });
});

test("outside Windows the event goes under the home cache folder", async ($, on) => {
  const { clock, writes } = setup(on, { HOME: "/home/u", HC_TERMINAL_ID: "t1" });
  on("fs.write", (_, e) => {
    writes.push({ path: e.path.replace(/\\/g, "/"), text: e.text });
    return { value: undefined };
  });
  on("tool.call", { tool: "Read" }, () => OK);
  await $.tool.call({ tool: "Read", file_path: "/tmp/a.jpg" });
  await clock.settle();
  expect(writes.length).toBe(1);
  expect(writes[0].path).toMatch(/^(C:)?\/home\/u\/\.cache\/herdr-control\/image-events\/\d+-[0-9a-f]{8}\.json$/);
});

test("a non-image, a failed read or a missing terminal write nothing", async ($, on) => {
  const { clock, writes } = setup(on, { LOCALAPPDATA: "C:\\Cache", HC_TERMINAL_ID: "t5c2" });
  on("fs.write", (_, e) => {
    writes.push({ path: e.path.replace(/\\/g, "/"), text: e.text });
    return { value: undefined };
  });
  let failing = false;
  on("tool.call", { tool: "Read" }, () => (failing ? ({ result: undefined, isError: true, text: "nope" } as never) : OK));
  await $.tool.call({ tool: "Read", file_path: "C:/notes/readme.md" });
  failing = true;
  await $.tool.call({ tool: "Read", file_path: "C:/shots/a.png" });
  await clock.settle();
  expect(writes.length).toBe(0);
});

test("outside Herdr nothing is logged", async ($, on) => {
  const { clock, writes } = setup(on, { LOCALAPPDATA: "C:\\Cache" });
  on("fs.write", (_, e) => {
    writes.push({ path: e.path.replace(/\\/g, "/"), text: e.text });
    return { value: undefined };
  });
  on("tool.call", { tool: "Read" }, () => OK);
  await $.tool.call({ tool: "Read", file_path: "C:/shots/a.png" });
  await clock.settle();
  expect(writes.length).toBe(0);
});

test("a failing write does not change the result", async ($, on) => {
  const { clock } = setup(on, { LOCALAPPDATA: "C:\\Cache", HC_TERMINAL_ID: "t5c2" });
  on("fs.write", () => {
    throw new Error("disk full");
  });
  on("tool.call", { tool: "Read" }, () => OK);
  const out = await $.tool.call({ tool: "Read", file_path: "C:/shots/a.png" });
  await clock.settle();
  expect(out.isError).not.toBe(true);
  expect(out.deny).toBeUndefined();
});

test("the result returns before a slow write ends", async ($, on) => {
  const { clock } = setup(on, { LOCALAPPDATA: "C:\\Cache", HC_TERMINAL_ID: "t5c2" });
  let finished = false;
  on("fs.write", async () => {
    await clock.sleep(60_000);
    finished = true;
    return { value: undefined };
  });
  on("tool.call", { tool: "Read" }, () => OK);
  const out = await $.tool.call({ tool: "Read", file_path: "C:/shots/a.png" });
  expect(out.deny).toBeUndefined();
  expect(finished).toBe(false);
  await clock.advance(60_000);
  expect(finished).toBe(true);
});

// Pasted pictures. The kit cannot answer `$.prompt.media`, so these run the
// exported handler with a fake `$`; the last tests use the kit's own `$`.
type Media = Record<string, unknown>;

function fake(opts: { env?: Record<string, string>; media?: Record<string, Media[] | (() => Promise<Media>)>; failWrite?: boolean }) {
  const env = opts.env ?? { LOCALAPPDATA: "C:\\Cache", HC_TERMINAL_ID: "t5c2" };
  const writes: { path: string; data: unknown }[] = [];
  const calls: { id: string; offset?: number }[] = [];
  const timers: (() => void)[] = [];
  const $ = {
    env: { get: async (n: string) => env[n] },
    clock: {
      now: async () => 1_800_000_000_000,
      sleep: (_ms: number, o?: { signal?: AbortSignal }) =>
        new Promise<void>((resolve, reject) => {
          timers.push(resolve);
          o?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    },
    fs: {
      write: async (path: string, data: unknown) => {
        if (opts.failWrite) throw new Error("disk full");
        writes.push({ path: path.replace(/\\/g, "/"), data });
      },
    },
    prompt: {
      media: async (a: { id: string; offset?: number }) => {
        calls.push(a);
        const m = opts.media?.[a.id];
        if (typeof m === "function") return m();
        return (m ?? [{ deny: "none" }])[a.offset ? 1 : 0];
      },
    },
  };
  return { $, writes, calls, timers };
}

const png = (id: string, filename?: string) => ({ type: "image", mediaType: "image/png", id, ...(filename ? { filename } : {}) });
const ok = (base64: string, extra: Media = {}): Media => ({ type: "image", mediaType: "image/png", base64, size: 3, ...extra });

async function run(f: ReturnType<typeof fake>, e: Record<string, unknown>) {
  const seen: unknown[] = [];
  const out = await onPrompt(f.$, e, async (x: unknown) => {
    seen.push(x);
    return { text: "result" };
  });
  await new Promise((r) => setTimeout(r, 5));
  return { out, seen };
}

test("a clipboard paste writes the picture, then its event", async () => {
  const f = fake({ media: { a: [ok("QUJD")] } });
  const e = { text: "look", attachments: [png("a")] };
  const { out, seen } = await run(f, e);
  expect(out).toEqual({ text: "result" });
  expect(seen).toEqual([e]);
  expect(seen[0]).toBe(e);
  expect(f.writes.length).toBe(2);
  const dir = "C:/Cache/herdr-control/image-events";
  expect(f.writes[0].path).toMatch(new RegExp(`^${dir}/claude-paste-1800000000000-[0-9a-f]{8}\\.png$`));
  expect(f.writes[0].data).toEqual({ base64: "QUJD" });
  expect(f.writes[1].path).toMatch(new RegExp(`^${dir}/1800000000000-[0-9a-f]{8}\\.json$`));
  expect(JSON.parse(f.writes[1].data as string)).toEqual({
    v: 1,
    at: 1_800_000_000_000,
    terminal: "t5c2",
    path: f.writes[0].path,
    kind: "pasted",
    tool: "prompt",
  });
});

test("the file name is kept and the type picks the extension", async () => {
  const f = fake({ media: { a: [ok("QUJD", { mediaType: "image/jpeg" })] } });
  await run(f, { text: "x", attachments: [png("a", "shot.jpeg")] });
  expect(f.writes[0].path).toMatch(/\.jpg$/);
  expect(JSON.parse(f.writes[1].data as string).name).toBe("shot.jpeg");
});

test("a Herdr paste is skipped, a clipboard paste beside it is not", async () => {
  const f = fake({ media: { a: [ok("QUJD")], b: [ok("REVG")] } });
  await run(f, { text: "x", attachments: [png("a", "herdr-paste-1766000000.png"), png("b")] });
  expect(f.calls.map((c) => c.id)).toEqual(["b"]);
  expect(f.writes.length).toBe(2);
  const g = fake({ media: { a: [ok("QUJD")] } });
  await run(g, { text: "x", attachments: [png("a", "HERDR-PASTE-17.PNG")] });
  expect(g.calls.length).toBe(0);
  expect(g.writes.length).toBe(0);
});

test("two pictures keep their order with distinct times", async () => {
  const f = fake({ media: { a: [ok("QQ==")], b: [ok("Qg==")] } });
  await run(f, { text: "x", attachments: [png("a"), png("b")] });
  expect(f.writes.length).toBe(4);
  expect(f.writes[0].data).toEqual({ base64: "QQ==" });
  expect(f.writes[2].data).toEqual({ base64: "Qg==" });
  expect(JSON.parse(f.writes[1].data as string).at).toBe(1_800_000_000_000);
  expect(JSON.parse(f.writes[3].data as string).at).toBe(1_800_000_000_001);
  expect(JSON.parse(f.writes[3].data as string).path).toBe(f.writes[2].path);
});

test("slices are joined in order", async () => {
  const f = fake({ media: { a: [ok("QUJD", { next: 3, size: 6 }), ok("REVG")] } });
  await run(f, { text: "x", attachments: [png("a")] });
  expect(f.calls).toEqual([{ id: "a" }, { id: "a", offset: 3 }]);
  expect(f.writes[0].data).toEqual({ base64: "QUJDREVG" });
});

test("outside Herdr nothing is read or written", async () => {
  const f = fake({ env: { LOCALAPPDATA: "C:\\Cache" }, media: { a: [ok("QUJD")] } });
  const { out } = await run(f, { text: "x", attachments: [png("a")] });
  expect(out).toEqual({ text: "result" });
  expect(f.calls.length).toBe(0);
  expect(f.writes.length).toBe(0);
  const g = fake({ env: { LOCALAPPDATA: "C:\\Cache", HC_TERMINAL_ID: "bad id!" }, media: { a: [ok("QUJD")] } });
  await run(g, { text: "x", attachments: [png("a")] });
  expect(g.calls.length).toBe(0);
});

test("a text-only prompt, or an unsupported type, is left alone", async () => {
  const f = fake({ media: { a: [ok("QUJD", { mediaType: "image/bmp" })] } });
  const { seen } = await run(f, { text: "just words" });
  expect(seen).toEqual([{ text: "just words" }]);
  expect(f.calls.length).toBe(0);
  await run(f, { text: "x", attachments: [{ type: "document", id: "a" }] });
  expect(f.calls.length).toBe(0);
  await run(f, { text: "x", attachments: [png("a")] });
  expect(f.writes.length).toBe(0);
});

test("unreadable, denied or throwing media leave the prompt unchanged", async () => {
  for (const media of [
    { a: [{ unreadable: "bad" }] },
    { a: [{ deny: "late" }] },
    {
      a: async () => {
        throw new Error("boom");
      },
    },
  ]) {
    const f = fake({ media: media as never });
    const e = { text: "x", attachments: [png("a")] };
    const { out, seen } = await run(f, e);
    expect(out).toEqual({ text: "result" });
    expect(seen.length).toBe(1);
    expect(seen[0]).toBe(e);
    expect(f.writes.length).toBe(0);
  }
});

test("a failing write leaves the prompt unchanged", async () => {
  const f = fake({ media: { a: [ok("QUJD")] }, failWrite: true });
  const e = { text: "x", attachments: [png("a")] };
  const { out, seen } = await run(f, e);
  expect(out).toEqual({ text: "result" });
  expect(seen).toEqual([e]);
});

test("slow media does not hold the prompt past the cap", async () => {
  const never = () => new Promise<Media>(() => {});
  const f = fake({ media: { a: [ok("QUJD")], b: never } });
  let done = false;
  const p = onPrompt(f.$, { text: "x", attachments: [png("a"), png("b")] }, async (x: unknown) => {
    done = true;
    return x;
  });
  await new Promise((r) => setTimeout(r, 5));
  expect(done).toBe(false);
  f.timers[0]();
  await p;
  expect(done).toBe(true);
  await new Promise((r) => setTimeout(r, 5));
  // what was read in time is kept, the slow picture is not
  expect(f.writes.length).toBe(2);
  expect(f.writes[0].data).toEqual({ base64: "QUJD" });
});

test("the kit: a prompt with an image passes through untouched", async ($, on) => {
  const { clock, writes } = setup(on, { LOCALAPPDATA: "C:\\Cache", HC_TERMINAL_ID: "t5c2" });
  on("fs.write", (_, e) => {
    writes.push({ path: e.path, text: e.text });
    return { value: undefined };
  });
  on("prompt.submit", (_, e) => ({ text: e.text }) as never);
  const out = await $.prompt.submit({ text: "hello", attachments: [{ type: "image", id: "a" }] } as never);
  await clock.settle();
  expect(out.text).toBe("hello");
  expect(writes.length).toBe(0);
});
