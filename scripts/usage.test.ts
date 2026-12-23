import { test, expect } from "bun:test";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../defaults/mods/usage/main.js", import.meta.url), "utf8");
const toggleSource = await readFile(new URL("../defaults/mods/sheet-side/usage.js", import.meta.url), "utf8");
const helpers = source.slice(source.indexOf("const SNIPPET ="), source.indexOf("\nexport default class"));
const { span, clock, reading } = new Function(`${helpers}; return { span, clock, reading };`)();

// Local times, so the expected clock reads the same in every time zone.
const at = (day: number, hour: number, minute: number) => new Date(2026, 6, day, hour, minute).getTime() / 1000;

test("a span is in its two largest units", () => {
  expect([5, 59 * 60, 3600, 2 * 3600 + 10 * 60, 24 * 3600, 3 * 86400 + 4 * 3600 + 120].map(span))
    .toEqual(["under a minute", "59 min", "1 h", "2 h 10 min", "1 d", "3 d 4 h"]);
});

test("another day's reset says which day", () => {
  const now = at(1, 12, 0);
  expect(clock(at(1, 14, 5), now)).toBe("14:05");
  expect(clock(at(4, 9, 0), now)).toBe("Sat 09:00");
  expect(clock(at(8, 11, 0), now)).toBe("8 Jul 11:00");
});

test("a limit past its reset shows 0 %, not the old number", () => {
  const now = at(1, 12, 0);
  expect(reading({ used_percent: 97, resets_at: now }, now)).toEqual({ percent: 0, when: "reset" });
  expect(reading({ used_percent: 79.6, resets_at: now + 2 * 3600 + 600 }, now))
    .toEqual({ percent: 80, when: "resets in 2 h 10 min · 14:10" });
});

const account = { vendor: "claude", account: "claude", name: "Claude", at: 0, limits: [] };

// The window with every `herdr-app` call recorded and one input.
function usage(shared: Record<string, unknown> = {}, on = { visible: true, checking: false }) {
  const calls: string[][] = [], watches = { open: 0 };
  let value = "";
  const input = { on() {}, value: () => value, set_value(v: string) { value = v; }, set_selected_range() {}, focus() {}, blur() {} };
  const define = new Function("View", "InputState", "exec", "watchFolder", "window", "knownAgents", "readTextFile", "appHome",
    "props", "shared", "setShared", "checking",
    source.replace(/^import .*;\n/gm, "").replace("export default class", "return class"));
  const Usage = define(class {}, { new: () => input },
    async (_command: string, args: string[]) => {
      calls.push(args.slice(1));
      return { code: 0, stderr: "", stdout: JSON.stringify({ folder: "/usage", accounts: [account] }) };
    },
    () => {
      watches.open++;
      let done!: (paths: string[]) => void;
      const pending = new Promise<string[]>(resolve => { done = resolve; });
      return Object.assign(pending, { cancel() { watches.open--; done([]); } });
    },
    () => ({ visible: on.visible }), async () => [], async () => null, () => "/app",
    () => ({ overlay: "o1" }), (key: string) => shared[key], (key: string, v: unknown) => { shared[key] = v; }, () => on.checking);
  const view = new Usage();
  const tasks: Promise<unknown>[] = [];
  const cx = { notify() {}, timer: { every() {} }, spawn(task: (cx: unknown) => Promise<unknown>) { tasks.push(task(cx)); } };
  view.init({}, cx);
  // A timer turn runs every promise continuation that is ready.
  const settled = () => new Promise(resolve => setTimeout(resolve));
  return { view, cx, calls, watches, shared, settled, type: (v: string) => { value = v; } };
}

test("the window tells the sidebar button which one is open", async () => {
  const { view, shared } = usage();
  expect(shared["usage.window"]).toBe("o1");
  shared["usage.window"] = "o2";
  view.close();
  expect(shared["usage.window"]).toBe("o2");
  shared["usage.window"] = "o1";
  view.close();
  expect(shared["usage.window"]).toBe(null);
  expect(usage({}, { visible: true, checking: true }).shared["usage.window"]).toBe(undefined);
});

test("nothing is read or watched while the window is hidden", async () => {
  const on = { visible: true, checking: false };
  const { view, cx, calls, watches, settled } = usage({}, on);
  await settled();
  expect([calls.length, watches.open]).toEqual([1, 1]);
  view.tick(cx);
  expect(calls.length).toBe(1);
  on.visible = false;
  view.tick(cx);
  view.tick(cx);
  await settled();
  expect([calls.length, watches.open]).toEqual([1, 0]);
  on.visible = true;
  view.tick(cx);
  await settled();
  expect([calls.length, watches.open]).toEqual([2, 1]);
});

test("renaming stores a name only when it differs from the default", async () => {
  const { view, cx, calls, settled, type } = usage();
  const saved = async (shown: object, typed: string) => {
    calls.length = 0;
    view.rename(shown, cx);
    type(typed);
    view.save(cx);
    view.save(cx); // the blur after Enter
    await settled();
    return calls.filter(args => args[0] === "name");
  };
  expect(await saved(account, "  Mine ")).toEqual([["name", "claude", "claude", "Mine"]]);
  expect(await saved(account, "Claude")).toEqual([]);
  expect(await saved({ ...account, custom_name: "Mine" }, "")).toEqual([["name", "claude", "claude", ""]]);
  expect(await saved({ ...account, custom_name: "Mine" }, "Claude")).toEqual([["name", "claude", "claude", ""]]);
});

test("the sidebar button closes the window it opened", () => {
  const shared: Record<string, unknown> = {}, done: unknown[][] = [];
  const toggle = new Function("closeOverlay", "run", "setShared", "shared",
    `${toggleSource.replace(/^import .*;\n/gm, "").replace("export function", "function")}; return toggleUsage;`)(
    (id: string) => done.push(["close", id]), (name: string, args: unknown) => done.push([name, args]),
    (key: string, v: unknown) => { shared[key] = v; }, (key: string) => shared[key]);
  toggle();
  shared["usage.window"] = "o1"; // what the window records
  toggle();
  expect(done).toEqual([["mod.open", { name: "usage" }], ["close", "o1"]]);
  expect(shared["usage.window"]).toBe(null);
});
