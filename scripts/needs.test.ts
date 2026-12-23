import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

// The "Needs you" mod without a window or a core: its files are a map.
const mod = (file: string, dir = "needs") => readFile(new URL(`../defaults/mods/${dir}/${file}`, import.meta.url), "utf8");
const strip = (source: string) => source.replace(/^import .*;\n/gm, "").replace(/^export (default )?/gm, "");
const load = (source: string, names: string[], bindings: Record<string, unknown>) =>
  new Function(...Object.keys(bindings), `${strip(source)}\nreturn { ${names.join(", ")} };`)(...Object.values(bindings));

const HOME = "/app/needs";
type Exec = { command: string; args: string[] };

async function harness() {
  const files = new Map<string, string>();
  const sends: Exec[] = [];
  const published: Record<string, number>[] = [];
  const notes: { title: string; body: string }[] = [];
  const stored = new Map<string, string>();
  const tasks: Promise<unknown>[] = [];
  const timers: ((cx: unknown) => void)[] = [];
  const shared: Record<string, unknown> = {};
  const world = {
    terminals: [{ address: "t1", created_ms: 10, labels: { "herdr.space": "s1" } }, { address: "t2", created_ms: 20, labels: { "herdr.space": "s2" } }],
    agents: [{ address: "t1", space: "s1" }, { address: "t2", space: "s2" }],
    spaces: [{ id: "s1", name: "api", active: true }, { id: "s2", name: "web", active: false }],
    reply: { code: 0, stdout: "", stderr: "" },
    focused: null as null | { agent: string },
  };
  // Elements that only remember their ids, so a test can see what was drawn.
  const ids: string[] = [];
  const element = () => {
    const el: any = new Proxy({}, { get: (_t, key) => (...args: any[]) => {
      if (key === "id") ids.push(args[0]);
      if (key === "when" && args[0]) args[1](el);
      return el;
    } });
    return el;
  };
  const screen = { div: element, h_flex: element, v_flex: element, image: element, svg: element,
    Textarea: { new: element }, formatted: element, theme: () => ({}), props: () => ({ bare: true }) };
  const needs = load(await mod("needs.js"), ["needsDir", "parse", "readItems", "stateOf", "placer", "follow", "NeedsCount"], {
    fs: {
      async readdir() { return [...files.keys()].map((path) => path.slice(HOME.length + 1)); },
      async mkdir() {},
    },
    appHome: () => "/app",
    readTextFile: async (path: string) => files.get(path) ?? null,
    watchFolder: () => new Promise(() => {}),
    terminals: () => world.terminals, agents: () => world.agents, spaces: () => world.spaces,
    shared: (key: string) => shared[key] ?? null,
    setShared: (key: string, value: Record<string, number>) => { shared[key] = value; if (key === "needs.open") published.push(value); },
    notify: (n: { title: string; body: string }) => notes.push(n),
    checking: () => false, window: () => ({ visible: true }),
    localStorage: { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => stored.set(key, value) },
  });
  const answers = load(await mod("answers.js"), ["draftOf", "answered", "ready", "message", "sendProblem", "isImage", "isAbsolute", "fileName", "fileUrl", "ago"], needs);
  const input = () => {
    let value = "";
    return { value: () => value, set_value(v: string) { value = v; }, set_auto_grow() {}, on() {}, release() {} };
  };
  const { Needs } = load(await mod("main.js"), ["Needs"], {
    ...needs, ...answers,
    View: class {},
    TextareaState: { new: ({ value }: { value: string }) => { const state = input(); state.set_value(value); return state; } },
    spaces: () => world.spaces, agents: () => world.agents, focused: () => world.focused, checking: () => false,
    ...screen,
    readTextFile: async (path: string) => files.get(path) ?? null,
    async writeTextFile(path: string, text: string, expected: string | null) {
      if (expected !== null && files.get(path) !== expected) throw new Error("stale");
      files.set(path, text);
    },
    async exec(command: string, args: string[]) { sends.push({ command, args }); await Promise.resolve(); return world.reply; },
    window: () => ({ visible: true, platform: "linux" }),
  });
  const cx = {
    notify() {},
    spawn(fn: (cx: unknown) => Promise<unknown>) { tasks.push(fn(cx)); },
    timer: { every() {}, after(_ms: number, fn: (cx: unknown) => void) { timers.push(fn); return { cancel: () => timers.splice(timers.indexOf(fn), 1) }; } },
  };
  // `follow` never ends: don't wait for it.
  const settled = async () => { for (let i = 0; i < 20; i++) await new Promise((done) => setTimeout(done, 0)); };
  const add = (id: string, terminal: string, extra: Record<string, unknown> = {}) => {
    const item = { id, rev: 1, terminal, born: terminal === "t1" ? 10 : 20, space: terminal === "t1" ? "s1" : "s2",
      title: `Item ${id}`, question: "", options: [{ label: "A" }, { label: "B" }], recommend: [], multi: false, files: [], updated_at: 1, ...extra };
    files.set(`${HOME}/${id}.json`, JSON.stringify(item));
  };
  const replyOf = (id: string) => JSON.parse(files.get(`${HOME}/${id}.reply.json`) ?? "{}");
  const view = async () => {
    const view = new Needs();
    view.init(undefined, cx);
    await settled();
    await view.load(cx);
    return view;
  };
  const drawn = (view: any) => { ids.length = 0; view.render(cx); return ids.filter((id) => /^needs-(n\d+|everyone|send)$/.test(id)); };
  return { files, sends, published, notes, shared, world, needs, answers, cx, timers, settled, add, replyOf, view, drawn };
}

test("Send pastes one message per lead with only the answered items", async () => {
  const h = await harness();
  h.add("n1", "t1");
  h.add("n2", "t1");
  h.add("n3", "t2", { options: [] });
  const view = await h.view();
  view.pick(view.entry("n1"), "B", h.cx);
  view.draft(view.entry("n3"), { text: "ship it\r\nafter lunch\u001b[201~" }, h.cx);
  await h.settled();
  expect(h.sends).toEqual([]);
  view.send(["n1", "n2", "n3"], h.cx);
  await h.settled();

  expect(h.sends.map(({ command, args }) => [command, ...args.slice(0, 4)])).toEqual([["hc", "send", "--json", "--", "t1"], ["hc", "send", "--json", "--", "t2"]]);
  const [first, second] = h.sends.map(({ args }) => args[4]);
  expect(first).toContain("(1):");
  expect(first).toContain("n1: Item n1\n  Answer: B");
  expect(first).toContain("herdr-app needs done <id> (n1).");
  expect(first.includes("n2")).toBe(false);
  expect(second).toContain("n3: Item n3\n  Answer: ship it\n  after lunch[201~");
  expect(/[\r\x1b]/.test(second)).toBe(false);
  expect(h.replyOf("n1").sent.picked).toEqual(["B"]);
  expect(h.replyOf("n1").draft).toBeUndefined();
  expect(h.files.has(`${HOME}/n2.reply.json`)).toBe(false);
  expect(h.needs.stateOf(view.entry("n1"))).toBe("answered");
  expect(h.needs.stateOf(view.entry("n2"))).toBe("open");
});

test("a failed send keeps the answers and says why", async () => {
  const h = await harness();
  h.add("n1", "t1");
  const view = await h.view();
  view.pick(view.entry("n1"), "A", h.cx);
  await h.settled();
  h.world.reply = { code: 9, stdout: '{"error":{"kind":"blocked","message":"t1 is blocked"}}', stderr: "" };
  view.send(["n1"], h.cx);
  await h.settled();
  expect(view.problems.length).toBe(1);
  expect(view.problems[0]).toContain("permission question");
  expect(h.replyOf("n1").sent).toBeUndefined();
  expect(h.replyOf("n1").draft.picked).toEqual(["A"]);
  h.world.reply = { code: 0, stdout: "", stderr: "" };
  view.send(["n1"], h.cx);
  await h.settled();
  expect(view.problems).toEqual([]);
  expect(h.replyOf("n1").sent.picked).toEqual(["A"]);
});

test("pressing Send twice sends once", async () => {
  const h = await harness();
  h.add("n1", "t1");
  const view = await h.view(), other = await h.view();
  view.pick(view.entry("n1"), "A", h.cx);
  await h.settled();
  await other.load(h.cx);
  view.send(["n1"], h.cx);
  view.send(["n1"], h.cx);
  other.send(["n1"], h.cx);
  await h.settled();
  expect(h.sends.length).toBe(1);
});

test("an item the lead changed or closed meanwhile is not sent", async () => {
  const h = await harness();
  h.add("n1", "t1");
  h.add("n2", "t1");
  const view = await h.view();
  view.pick(view.entry("n1"), "A", h.cx);
  view.pick(view.entry("n2"), "A", h.cx);
  await h.settled();
  h.add("n1", "t1", { rev: 2 });
  h.add("n2", "t1", { closed_at: 5 });
  view.send(["n1", "n2"], h.cx);
  await h.settled();
  expect(h.sends).toEqual([]);
  const draft = h.answers.draftOf(view.entry("n1"));
  expect([draft.picked, draft.stale]).toEqual([["A"], true]);
  view.draft(view.entry("n1"), {}, h.cx);
  expect(h.answers.ready(view.entry("n1"))).toBe(true);
});

test("nothing is sent to a terminal that is gone, or one that took its id", async () => {
  const h = await harness();
  h.add("n1", "t1", { born: 9 });
  h.add("n2", "t7", { space: "s1" });
  const view = await h.view();
  view.pick(view.entry("n1"), "A", h.cx);
  view.pick(view.entry("n2"), "A", h.cx);
  view.send(["n1", "n2"], h.cx);
  await h.settled();
  expect(h.sends).toEqual([]);
  expect(view.problems.length).toBe(2);
  expect(h.needs.placer()(view.entry("n2").item)).toEqual({ space: "s1", gone: true });
});

test("options pick one, or several in the order they're listed", async () => {
  const h = await harness();
  h.add("n1", "t1");
  h.add("n2", "t1", { multi: true });
  const view = await h.view();
  for (const label of ["A", "B"]) {
    view.pick(view.entry("n1"), label, h.cx);
    view.pick(view.entry("n2"), label === "A" ? "B" : "A", h.cx);
  }
  expect(h.answers.draftOf(view.entry("n1")).picked).toEqual(["B"]);
  expect(h.answers.draftOf(view.entry("n2")).picked).toEqual(["A", "B"]);
  view.pick(view.entry("n1"), "B", h.cx);
  expect(h.answers.answered(h.answers.draftOf(view.entry("n1")))).toBe(false);
  await h.settled();
  expect(h.replyOf("n1").draft).toBeUndefined();
});

test("drafts are on disk for the next copy of the panel", async () => {
  const h = await harness();
  h.add("n1", "t1");
  const view = await h.view();
  view.pick(view.entry("n1"), "A", h.cx);
  view.draft(view.entry("n1"), { text: "but later" }, h.cx);
  await h.settled();
  const again = await h.view();
  expect(h.answers.draftOf(again.entry("n1"))).toEqual({ picked: ["A"], text: "but later", stale: false });
});

test("open items are counted per space, unless the panel is turned off", async () => {
  const h = await harness();
  h.add("n1", "t1");
  h.add("n2", "t2");
  h.add("n3", "t2");
  h.add("n4", "t7", { space: "s1" });
  h.add("n5", "t1", { closed_at: 2 });
  const count = new h.needs.NeedsCount(h.cx);
  await h.settled();
  expect(count.counts()).toEqual({ s1: 2, s2: 2 });
  count.counts();
  expect(h.published).toEqual([{ s1: 2, s2: 2 }]);
  h.shared["workspace.panels.off"] = ["needs"];
  expect(count.counts()).toEqual({});
});

test("one notification for a batch that arrives in a space that isn't shown", async () => {
  const h = await harness();
  h.add("n1", "t2");
  const count = new h.needs.NeedsCount(h.cx);
  await h.settled();
  expect(h.notes).toEqual([]);
  h.add("n2", "t2");
  count.take(await h.needs.readItems(), h.cx);
  h.add("n3", "t2");
  h.add("n4", "t1");
  count.take(await h.needs.readItems(), h.cx);
  expect(h.timers.length).toBe(1);
  h.timers.pop()!(h.cx);
  expect(h.notes.map(({ title, body }) => [title, body])).toEqual([["Needs you", "2 new items in web"]]);
  // A restart reads the same items again.
  const again = new h.needs.NeedsCount(h.cx);
  await h.settled();
  expect(again.open.length).toBe(4);
  expect(h.timers).toEqual([]);
});

test("file paths become file URLs, and text is made safe to paste", async () => {
  const h = await harness();
  expect(h.answers.fileUrl("/tmp/a b/#1?.png")).toBe("file:///tmp/a%20b/%231%3F.png");
  expect(h.answers.fileUrl("C:\\shots\\x y.png")).toBe("file:///C:/shots/x%20y.png");
  expect(h.answers.isAbsolute("shots/x.png")).toBe(false);
  expect(h.answers.sendProblem({ code: 3, stdout: '{"error":{"kind":"not_found"}}', stderr: "" }, "api")).toBe("Not sent: api's terminal is gone.");
  expect(h.answers.sendProblem({ code: 5, stdout: "", stderr: "hc: still starting.\n" }, "api")).toBe("Not sent to api: hc: still starting.");
});

test("an agent's images become links, and code keeps its text", async () => {
  let shown = "";
  const element = { raw_html: () => element, selectable: () => element };
  const { formatted } = load(await mod("text.js"), ["formatted"], { TextView: { markdown(_id: string, text: string) { shown = text; return element; } } });
  formatted("q", "![a](https://x.test/a.png) see![b](b.png) ![c][ref] ![d] ![e [f]](HTTP://x.test)");
  expect(/(?<!\u200b)!\[[^\]]*\]\(http/i.test(shown)).toBe(false);
  expect(shown).toBe("[a](https://x.test/a.png) see!\u200b[b](b.png) !\u200b[c][ref] !\u200b[d] !\u200b[e [f]](HTTP://x.test)");
  const code = "`vec![1, 2]` `vec![[0; 3]; 4]` `#![allow(dead_code)]` `println![x]` if !done {}";
  formatted("q", code);
  expect(shown).toBe(code);
});

test("the focused lead's items show, or all of the space's when it has none", async () => {
  const h = await harness();
  h.world.terminals.push({ address: "t3", created_ms: 30, labels: { "herdr.space": "s1" } });
  h.add("n1", "t1");
  h.add("n2", "t3", { born: 30, space: "s1" });
  h.add("n3", "t2");
  const view = await h.view();
  h.world.focused = { agent: "t1" };
  expect(h.drawn(view)).toEqual(["needs-n1", "needs-everyone"]);
  view.everyone = "s1";
  expect(h.drawn(view)).toEqual(["needs-n1", "needs-n2"]);
  h.world.focused = { agent: "t3" };
  expect(h.drawn(view)).toEqual(["needs-n2", "needs-everyone"]);
  h.world.focused = { agent: "t9" };
  expect(h.drawn(view)).toEqual(["needs-n1", "needs-n2"]);
  h.world.spaces = [{ id: "s1", name: "api", active: false }, { id: "s2", name: "web", active: true }];
  expect(h.drawn(view)).toEqual(["needs-n3"]);
  view.pick(view.entry("n3"), "A", h.cx);
  expect(h.drawn(view)).toEqual(["needs-n3", "needs-send"]);
});

test("the tab rows read items with the same code as the panel", async () => {
  const panel = await mod("needs.js");
  for (const dir of ["sheet-tabs", "tabs"]) expect(await mod("needs.js", dir)).toBe(panel);
});
