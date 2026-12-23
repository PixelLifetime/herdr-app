// The conversation preview mod. Every log here is made up.
import { test, expect } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as logs from "../defaults/mods/preview/log.js";
import * as markdown from "../defaults/mods/preview/markdown.js";

const { Log, READ, parseRead, toolSummary, utf8Length } = logs;
const { splitFences, safeMarkdown, keepLines, imageNames, candidates, fileUrl } = markdown;

const sh = (script: string, ...args: (string | number)[]) =>
  execFileSync("sh", ["-c", script, "sh", ...args.map(String)], { maxBuffer: 64 << 20 }).toString("utf8");
const reader = (path: string) => async (from: number, length: number) => parseRead(sh(READ, path, from, length));

let count = 0;
const record = (type: string, content: unknown, extra: object = {}) =>
  JSON.stringify({ isSidechain: false, type, uuid: `u${++count}`, cwd: "/work", message: { role: type, content }, ...extra }) + "\n";
const say = (text: string, extra: object = {}) => record("assistant", [{ type: "text", text }], extra);
const texts = (log: any) => log.items.map((item: any) => item.text);

async function folder(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "herdr-preview-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const code = (lang: string, body: string) => ({ type: "code", lang, code: body });
const prose = (body: string) => ({ type: "text", text: body });

test("splits a reply at its code fences", () => {
  const reply = [
    "Intro.", "", "```js", "const a = 1;", "```", "",
    "- item", "", "    ~~~~sh", "    echo ```", "      indented", "    ~~~~", "",
    "1. two", "   ```", "   x", "   ```",
    "> ```py", "> q = 1", "> ```", "",
    "```go", "unclosed",
  ].join("\n");
  expect(splitFences(reply)).toEqual([
    prose("Intro."), code("js", "const a = 1;"),
    prose("- item"), code("sh", "echo ```\n  indented"),
    prose("1. two"), code("", "x"),
    code("py", "q = 1"),
    code("go", "unclosed"),
  ]);
});

test("ends a block only at its own fence, or with its list item", () => {
  expect(splitFences("````\n```\n````")).toEqual([code("", "```")]);
  expect(splitFences("```\n~~~\n```")).toEqual([code("", "~~~")]);
  expect(splitFences("- a\n  ```\n  b\nafter")).toEqual([prose("- a"), code("", "b"), prose("after")]);
  expect(splitFences("``` not`a fence")).toEqual([prose("``` not`a fence")]);
  expect(splitFences("    ```\n    indented code, not a fence")).toEqual([prose("    ```\n    indented code, not a fence")]);
});

test("keeps the code exactly, without the fence or the list's indentation", () => {
  expect(splitFences("```\n\tx  \n\n\ty\n```\n")).toEqual([code("", "\tx  \n\n\ty")]);
  // A tab is as wide as four columns: it stays inside the item, less the item's indentation.
  expect(splitFences("1. a\n\n   ```\n   x\n\ty\n   ```\n2. b")).toEqual([prose("1. a"), code("", "x\n y"), prose("2. b")]);
  expect(splitFences("- run:\r\n\r\n  ```fish\r\n  set -x A 1\r\n    and more\r\n  ```")).toEqual([
    prose("- run:"), code("fish", "set -x A 1\n  and more"),
  ]);
});

test("leaves no image in the Markdown it shows", () => {
  const tricky = [
    "![a](https://x.test/p.png)", '![](https://x.test/p.png "t")', "[![badge](https://x.test/b.png)](https://x.test)",
    "![r][ref]\n\n[ref]: https://x.test/p.png", "`code ![x](https://x.test/c.png)`", "!![a](b.png)", "\\![a](https://x.test/e.png)",
    "![a](data:image/png;base64,AAAA)", "``` ![a](https://x.test/u.png)", "![a](<https://x.test/p q.png>)",
    "`a` ![x](https://x.test/1.png) `b`", "![a [b]](https://x.test/n.png)", "![a\nb](https://x.test/m.png)",
    "``two `ticks` ![x](https://x.test/t.png)``", "![a](https://x.test/(1).png)",
  ];
  for (const text of tricky) expect(safeMarkdown(text)).not.toContain("![");
  expect(safeMarkdown("See ![a](https://x.test/p.png).")).toBe("See [a](https://x.test/p.png).");
  expect(safeMarkdown("![](https://x.test/p.png)")).toBe("[https://x.test/p.png](https://x.test/p.png)");
  expect(safeMarkdown("[![b](https://x.test/b.png)](https://x.test)")).toBe("[b](https://x.test)");
  expect(safeMarkdown("![a](data:image/png;base64,AAAA)")).toBe("a");
  expect(keepLines("one\ntwo\n\nthree")).toBe("one  \ntwo\n\nthree");
});

test("finds the images a paragraph names", () => {
  expect(imageNames('See ![p](out/plot.png) and [chart](./chart.svg "c").')).toEqual([{ name: "out/plot.png" }, { name: "./chart.svg" }]);
  expect(imageNames("Saved `/tmp/my plot.png`, `~/shots/a.JPG` and **plot.webp**.")).toEqual([
    { name: "/tmp/my plot.png", words: ["plot.png"] }, { name: "~/shots/a.JPG" }, { name: "plot.webp" },
  ]);
  expect(imageNames("Wrote (b.bmp), c.jpeg:12 and d.gif.")).toEqual([{ name: "b.bmp" }, { name: "c.jpeg" }, { name: "d.gif" }]);
  expect(imageNames("Run `magick in.png out`")).toEqual([{ name: "in.png" }]);
  expect(imageNames("![r](https://x.test/r.png) [l](https://x.test/l.png) https://x.test/s.png")).toEqual([{ url: "https://x.test/r.png" }]);
  expect(imageNames("Only .png files, a.pngx, notes.md and ftp://x.test/a.png")).toEqual([]);
});

test("resolves names against the folder, home and the files the tools used", () => {
  const options = { cwd: "/work", home: "/home/me", paths: ["/other/out/a.png", "/work/out/b.png"] };
  expect(candidates("~/x.png", options)).toEqual(["/home/me/x.png"]);
  expect(candidates("/abs/x.png", options)).toEqual(["/abs/x.png"]);
  expect(candidates("./plots/x.png", options)).toEqual(["/work/plots/x.png"]);
  expect(candidates("a.png", options)).toEqual(["/work/a.png", "/other/out/a.png"]);
  expect(candidates("file:///work/a%20b.png", options)).toEqual(["/work/a b.png"]);
  expect(fileUrl("/work/a b#1?.png")).toBe("file:///work/a%20b%231%3F.png");
});

test("shows what was said, not what the machinery noted", async () => {
  await folder(async (dir) => {
    const path = join(dir, "log.jsonl");
    await writeFile(path, [
      record("user", "Hello<system-reminder>hidden</system-reminder>"),
      record("user", [{ type: "text", text: "Two" }, { type: "image", source: {} }]),
      record("user", "meta", { isMeta: true }),
      record("user", "side", { isSidechain: true }),
      record("user", "summary", { isCompactSummary: true }),
      record("user", [{ type: "tool_result", tool_use_id: "x", content: "output" }]),
      record("user", "<task-notification>done</task-notification>", { origin: { kind: "task-notification" } }),
      record("user", "<command-name>/model</command-name>\n<command-args>best</command-args>"),
      record("user", "<local-command-stdout>ok</local-command-stdout>"),
      record("assistant", [{ type: "thinking", thinking: "hmm" }]),
      say("Answer."),
      record("assistant", [{ type: "tool_use", name: "Bash", input: { command: "a" } }]),
      record("assistant", [{ type: "tool_use", name: "Bash", input: { command: "b" } }]),
      record("assistant", [{ type: "tool_use", name: "Read", input: { file_path: "/work/a.ts" } }]),
      record("assistant", [{ type: "tool_use", name: "Read", input: { file_path: "/work/a.ts" } }]),
      record("assistant", [{ type: "tool_use", name: "Edit", input: { file_path: "/work/b.ts" } }]),
      JSON.stringify({ type: "attachment", uuid: "q1", attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "human" }, prompt: "While you work" } }) + "\n",
      JSON.stringify({ type: "attachment", uuid: "q2", attachment: { type: "queued_command", commandMode: "prompt", origin: { kind: "peer" }, prompt: "from a peer" } }) + "\n",
      JSON.stringify({ type: "something-new", uuid: "z" }) + "\n",
      '{"type":"user", broken\n',
      record("user", [{ type: "text", text: "[Request interrupted by user]" }]),
    ].join(""));
    const log = new Log(reader(path));
    await log.refresh();
    expect(log.items.map((item: any) => [item.kind, item.text ?? toolSummary(item.uses)])).toEqual([
      ["user", "Hello"], ["user", "Two"], ["user", "/model best"], ["assistant", "Answer."],
      ["tools", "Ran 2 commands, read 1 file, edited 1 file"],
      ["user", "While you work"], ["note", "Interrupted"],
    ]);
    expect([...log.paths]).toEqual(["/work/a.ts", "/work/b.ts"]);
    expect(log.unknown).toBe(false);
    await writeFile(path, '{"kind":"other"}\n{"kind":"other"}\n');
    await log.refresh();
    expect(log.items).toEqual([]);
    expect(log.unknown).toBe(true);
  });
});

test("counts the bytes of what it read", () => {
  for (const text of ["plain", "é — 🎉\n", "漢字"]) expect(utf8Length(text)).toBe(Buffer.byteLength(text));
  // Each stray byte of a split character decodes as one replacement character.
  expect(utf8Length(Buffer.from("🎉x").subarray(1).toString("utf8"))).toBe(4);
});

test("reads what is appended, across a split character and a split line", async () => {
  await folder(async (dir) => {
    const path = join(dir, "log.jsonl");
    await writeFile(path, say("first"));
    const log = new Log(reader(path));
    await log.refresh();
    const line = Buffer.from(say("héllo — 🎉 done"));
    const split = line.indexOf(Buffer.from("🎉")) + 2;
    await appendFile(path, line.subarray(0, split));
    expect(await log.refresh()).toBe(false);
    expect(texts(log)).toEqual(["first"]);
    await appendFile(path, line.subarray(split));
    expect(await log.refresh()).toBe(true);
    await appendFile(path, say("after"));
    await log.refresh();
    expect(texts(log)).toEqual(["first", "héllo — 🎉 done", "after"]);
    expect(await log.refresh()).toBe(false);
    expect(log.end).toBe((await readFile(path)).length);
  });
});

test("reads a long log from its end, and earlier parts on request", async () => {
  await folder(async (dir) => {
    const path = join(dir, "log.jsonl");
    const all = Array.from({ length: 60 }, (_, i) => `message ${i} ${"é🎉".repeat(i % 5)}`);
    await writeFile(path, all.map(say).join(""));
    const log = new Log(reader(path), 420);
    await log.refresh();
    expect(log.start).toBeGreaterThan(0);
    expect(texts(log)).toEqual(all.slice(-log.items.length));
    while (log.start) await log.earlier();
    expect(texts(log)).toEqual(all);
    expect(await log.earlier()).toBe(false);
    await appendFile(path, say("newest"));
    await log.refresh();
    expect(texts(log)).toEqual([...all, "newest"]);
  });
});

test("skips a line too long to read", async () => {
  await folder(async (dir) => {
    const path = join(dir, "log.jsonl");
    await writeFile(path, say("first"));
    const log = new Log(reader(path), 400);
    await log.refresh();
    await appendFile(path, record("user", [{ type: "tool_result", tool_use_id: "x", content: "y".repeat(1500) }]) + say("last"));
    await log.refresh();
    expect(texts(log)).toEqual(["first", "last"]);
  });
});

test("starts over when the log shrank or was replaced or rewritten", async () => {
  await folder(async (dir) => {
    const path = join(dir, "log.jsonl");
    await writeFile(path, say("one") + say("two"));
    const log = new Log(reader(path));
    await log.refresh();
    await truncate(path, 0);
    await appendFile(path, say("shorter"));
    await log.refresh();
    expect(texts(log)).toEqual(["shorter"]);
    await writeFile(join(dir, "next"), say("replaced") + say("and longer"));
    await rename(join(dir, "next"), path);
    await log.refresh();
    expect(texts(log)).toEqual(["replaced", "and longer"]);
    await writeFile(path, say("rewritten in place, with a much longer text than before ".repeat(8)));
    await log.refresh();
    expect(log.items).toHaveLength(1);
    expect(log.items[0].text).toContain("rewritten in place");
  });
});

// The view, with the host's calls stubbed and its shell commands run for real.
function node(kind: string, ...args: any[]): any {
  const self: any = { kind, args, children: [] as any[] };
  const chain: any = new Proxy(self, {
    get(_target, key) {
      if (key === "node") return self;
      if (key === "then") return undefined;
      if (key === "child") return (child: any) => (self.children.push(child), chain);
      if (key === "children") return (list: any[]) => (self.children.push(...list), chain);
      if (key === "when") return (on: boolean, apply: any) => (on && apply(chain), chain);
      return () => chain;
    },
  });
  return chain;
}

function drawn(element: any, found: { markdown: string[]; images: string[]; words: string[] } = { markdown: [], images: [], words: [] }) {
  if (typeof element === "string") found.words.push(element);
  else if (element?.node) {
    const { kind, args, children } = element.node;
    if (kind === "markdown") found.markdown.push(args[1]);
    if (kind === "image") found.images.push(args[0]);
    for (const child of children) drawn(child, found);
  }
  return found;
}

async function preview(dir: string, terminal = "t1") {
  const state = { pid: 100, reads: [] as string[], calls: [] as any[], scripts: [] as string[] };
  const source = await readFile(new URL("../defaults/mods/preview/main.js", import.meta.url), "utf8");
  const element = (kind: string) => (...args: any[]) => node(kind, ...args);
  const stubs: Record<string, any> = {
    View: class {}, div: element("div"), h_flex: element("div"), v_flex: element("div"), svg: element("svg"), image: element("image"),
    TextView: { markdown: element("markdown") }, Scrollbar: { horizontal: element("scrollbar") },
    ScrollHandle: { new: () => ({ content_size: () => ({ height: 0 }), offset: () => ({ y: 0 }), viewport_size: () => ({ height: 0 }), scroll_to_item() {} }) },
    exec: async (program: string, args: string[]) => {
      state.calls.push([program, args]);
      // The environment of the made-up process.
      if (program === "sh" && args[1].includes("environ")) { state.scripts.push(args[1]); return { code: 0, stdout: "", stderr: "" }; }
      return { code: 0, stdout: execFileSync(program, args).toString("utf8"), stderr: "" };
    },
    hc: async (args: string[]) => { state.calls.push(["hc", args]); return { code: 0, stdout: JSON.stringify({ foreground: { pid: state.pid } }), stderr: "" }; },
    readTextFile: async (path: string) => { state.reads.push(path); return readFile(path, "utf8").catch(() => null); },
    watchFolder: () => Object.assign(new Promise(() => {}), { cancel() {} }),
    terminals: () => [], panes: () => [], spaces: () => [], layout: () => null, props: () => ({ terminal }), settings: () => ({}), theme: () => ({}),
    window: () => ({ visible: true }), run() {}, home: () => dir, openOverlay() {}, closeOverlay() {}, checking: () => false,
    ...logs, ...markdown,
  };
  const body = source.replace(/^import .*;\n/gm, "").replace("export default class", "return class");
  const View = new Function(...Object.keys(stubs), body)(...Object.values(stubs));
  const view = new View();
  const cx: any = { timer: { every() {} }, spawn: (task: any) => void task(cx), sleep: async () => {}, notify() {} };
  const settled = async () => { do await new Promise((done) => setTimeout(done, 5)); while (view.busy); };
  view.init(undefined, cx);
  await settled();
  const again = async () => { view.request(cx, { full: true }); await settled(); };
  return { view, state, again, draw: () => view.visible().map((item: any) => view.message({}, item)) };
}

const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];

async function conversation(dir: string, pid: number, id: string, log: string) {
  const claude = join(dir, ".claude");
  await mkdir(join(claude, "sessions"), { recursive: true });
  await mkdir(join(claude, "projects", "-somewhere-else"), { recursive: true });
  await writeFile(join(claude, "sessions", `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: dir }));
  await writeFile(join(claude, "projects", "-somewhere-else", `${id}.jsonl`), log);
}

test("follows the terminal to the next conversation", async () => {
  await folder(async (dir) => {
    await conversation(dir, 100, ids[0], say("first"));
    const { view, state, again } = await preview(dir);
    expect(texts(view.log)).toEqual(["first"]);
    // /clear and /resume: the same process, another session.
    await conversation(dir, 100, ids[1], say("second"));
    await again();
    expect(texts(view.log)).toEqual(["second"]);
    // Claude Code restarted.
    await conversation(dir, 200, ids[2], say("third"));
    state.pid = 200;
    await again();
    expect(texts(view.log)).toEqual(["third"]);
    // It exited: the conversation stays, with a note.
    state.pid = 300;
    await again();
    expect(texts(view.log)).toEqual(["third"]);
    expect(view.note).toBe("Claude Code isn't running in this terminal.");
    // Only session files are read, and the process id is an argument, never part of a script.
    for (const path of state.reads) expect(path).toMatch(/\/sessions\/\d+\.json$/);
    expect(state.calls.filter(([program, args]) => program === "sh" && args[1].includes("environ")).map(([, args]) => args[3])).toEqual(["100", "200", "300"]);
  });
});

test("takes no other value out of the process's environment", async () => {
  if (process.platform !== "linux") return;
  await folder(async (dir) => {
    await conversation(dir, 100, ids[0], say("first"));
    const { state } = await preview(dir);
    const child = spawn("sleep", ["5"], { env: { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: "/some where", SECRET_TOKEN: "hunter2" } });
    try {
      await new Promise((done) => child.on("spawn", done));
      expect(sh(state.scripts[0], child.pid!)).toBe("/some where\n");
    } finally {
      child.kill();
    }
  });
});

test("says one sentence for a terminal it can't follow", async () => {
  await folder(async (dir) => {
    const remote = await preview(dir, "laptop/t1");
    expect(remote.state.calls).toEqual([]);
    expect(remote.view.note).toContain("another machine");
    await mkdir(join(dir, ".claude", "sessions"), { recursive: true });
    await writeFile(join(dir, ".claude", "sessions", "100.json"), JSON.stringify({ sessionId: "../../x", cwd: dir }));
    const odd = await preview(dir);
    expect(odd.view.note).toContain("doesn't know");
    expect(odd.state.calls.some(([program]) => program === "find")).toBe(false);
  });
});

test("draws local images and fetches no remote one", async () => {
  await folder(async (dir) => {
    await writeFile(join(dir, "plot.png"), "not really a picture");
    await conversation(dir, 100, ids[0], say(
      "Here is plot.png and missing.png.\n\n![secret](https://evil.test/p.png?q=data)\n\nA <img src=https://evil.test/h.png> tag."
      + "\n\n```md\n![in code](https://evil.test/c.png)\n```",
      { cwd: dir },
    ));
    const { draw } = await preview(dir);
    const { markdown: shown, images, words } = drawn(node("root").children(draw()));
    expect(images).toHaveLength(1);
    expect(images[0]).toMatch(/^file:\/\/.*\/plot\.png\?v=\d+-20$/);
    // The code block is shown as code; no other Markdown has image syntax left.
    for (const text of shown.filter((text) => !text.startsWith("```"))) expect(text).not.toContain("![");
    expect(shown.filter((text) => text.startsWith("```"))).toEqual(["```md\n![in code](https://evil.test/c.png)\n```"]);
    expect(words.some((word) => word.startsWith("Web image: evil.test/p.png"))).toBe(true);
  });
});
