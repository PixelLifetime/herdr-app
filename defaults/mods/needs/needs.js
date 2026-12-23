// What lead agents asked with `herdr-app needs` (needs/*.json in the app's
// folder). The same file is in the needs, sheet-tabs and tabs mods: a mod can
// only import its own files.
import * as fs from "fs/promises";
import { appHome, readTextFile, watchFolder, terminals, agents, spaces, shared, setShared, notify, checking, window } from "herdr";

export const needsDir = () => `${appHome()}/needs`;

export function parse(text) {
  try {
    const value = JSON.parse(text ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

// [{ item, reply }], oldest first. The command writes items, the panel their replies.
export async function readItems() {
  let names;
  try { names = new Set(await fs.readdir(needsDir())); } catch { return []; }
  const read = async (name) => names.has(name) ? parse(await readTextFile(`${needsDir()}/${name}`).catch(() => null)) : null;
  const all = await Promise.all([...names].filter((name) => /^n[1-9]\d{0,11}\.json$/.test(name)).map(async (name) => {
    const id = name.slice(0, -5), item = await read(name);
    if (item?.id !== id) return null;
    for (const key of ["options", "recommend", "files"]) if (!Array.isArray(item[key])) item[key] = [];
    return { item, reply: (await read(`${id}.reply.json`)) ?? {} };
  }));
  return all.filter(Boolean).sort((a, b) => Number(a.item.id.slice(1)) - Number(b.item.id.slice(1)));
}

export function stateOf({ item, reply }) {
  if (item.closed_at || reply.dismissed_at) return "closed";
  return reply.sent?.rev === item.rev ? "answered" : "open";
}

// Where an item belongs now: its terminal's space, or the one it was asked in
// once that terminal is gone (or its id belongs to a later one).
export function placer() {
  const live = new Map(terminals().map((t) => [t.address, t]));
  const shown = new Map(agents().map((a) => [a.address, a.space]));
  return (item) => {
    let record = live.get(item.terminal);
    if (record && item.born && record.created_ms && item.born !== record.created_ms) record = null;
    if (!record) return { space: item.space ?? null, gone: true };
    let space = shown.get(item.terminal) || record.labels?.["herdr.space"];
    for (let i = 0; !space && record?.parent && i < 4; i++) {
      record = live.get(record.parent);
      space = record?.labels?.["herdr.space"];
    }
    return { space: space || item.space || null, gone: false };
  };
}

// Runs `load` now and whenever the folder changes.
export function follow(cx, load) {
  cx.spawn(async (cx) => {
    try { await fs.mkdir(needsDir(), { recursive: true }); } catch {}
    try {
      for (;;) {
        const change = watchFolder(needsDir());
        await load(cx);
        await change;
      }
    } catch {}
  });
  // Where the folder can't be watched.
  cx.timer.every(10000, (cx) => { if (window()?.visible) cx.spawn(load); });
}

// Turned off in the welcome. Saved panel lists don't name "needs", so it has
// its own "off" list.
export const turnedOff = () => Boolean(shared("workspace.panels.off")?.includes("needs"));

// The open items per space: the number on the tab bar's button and, through
// shared "needs.open", on the sidebar's spaces. It also says when some arrive
// in a space that isn't shown.
export class NeedsCount {
  constructor(cx) {
    this.open = [];
    this.loaded = false;
    this.waiting = 0;
    if (!checking()) follow(cx, async (cx) => this.take(await readItems(), cx));
  }

  take(list, cx) {
    this.open = list.filter((entry) => stateOf(entry) === "open").map((entry) => entry.item);
    this.loaded = true;
    const seen = this.seen();
    if (!seen) this.remember();
    else {
      // One notification per batch: wait until no more arrive.
      const fresh = this.open.filter((item) => !seen.includes(item.id)).length;
      if (fresh !== this.waiting) {
        this.waiting = fresh;
        this.timer?.cancel();
        this.timer = fresh ? cx.timer.after(2000, () => this.announce()) : null;
      }
    }
    cx.notify();
  }

  seen() {
    try {
      const ids = JSON.parse(localStorage.getItem("needs.seen") ?? "null");
      return Array.isArray(ids) ? ids : null;
    } catch { return null; }
  }

  remember() {
    localStorage.setItem("needs.seen", JSON.stringify(this.open.map((item) => item.id)));
  }

  announce() {
    const seen = this.seen() ?? [], place = placer(), all = spaces();
    const away = this.open.filter((item) => !seen.includes(item.id))
      .map((item) => ({ item, space: all.find((s) => s.id === place(item).space) }))
      .filter(({ space }) => space && !space.active);
    this.waiting = 0;
    this.remember();
    if (!away.length || turnedOff()) return;
    const names = [...new Set(away.map(({ space }) => space.name))].join(", ");
    notify({
      title: "Needs you",
      body: away.length === 1 ? `${names}: ${away[0].item.title}` : `${away.length} new items in ${names}`,
      action: { name: "space.select", args: { id: away[0].space.id } },
    });
  }

  // Call from render.
  counts() {
    const place = placer(), out = {};
    for (const item of turnedOff() ? [] : this.open) {
      const { space } = place(item);
      if (space) out[space] = (out[space] ?? 0) + 1;
    }
    if (this.loaded) {
      // Key order may differ after the round trip: compare the entries.
      const old = shared("needs.open") ?? {}, keys = Object.keys(out);
      if (keys.length !== Object.keys(old).length || keys.some((key) => old[key] !== out[key])) setShared("needs.open", out);
    }
    return out;
  }
}
