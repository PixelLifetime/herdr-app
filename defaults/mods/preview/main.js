// A Claude Code terminal's conversation as formatted text, in a pane beside it:
//   run("pane.split", { direction: "right", pane, mod: "preview", props: { terminal } })
// Reads the log Claude Code keeps on this computer. It writes nothing and fetches
// nothing by itself. With props { image } it is the large view of one picture.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextView, ScrollHandle, Scrollbar } from "gpui-base";
import { exec, hc, readTextFile, watchFolder, terminals, panes, spaces, layout, props, settings, theme, window, run, home, openFile, openOverlay, closeOverlay, checking } from "herdr";
import { Log, READ, parseRead, toolSummary } from "./log.js";
import { splitFences, safeMarkdown, keepLines, imageNames, linkName, candidates, fileUrl } from "./markdown.js";

const TICK = 1000, POLL = 5000, SETTLE = 300;
const SHOWN = 40, MORE = 30, MOST = 60; // messages drawn
const BIGGEST = 16 * 1024 * 1024; // what image() loads
const CODE_LINES = 300;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// Only this variable leaves the process's environment: others hold secrets.
const CONFIG = 'tr "\\0" "\\n" <"/proc/$1/environ" 2>/dev/null | sed -n "s/^CLAUDE_CONFIG_DIR=//p"';
const STAT = 'i=0; for p do if [ -f "$p" ]; then echo "$i $(stat -L -c "%s %Y" -- "$p" 2>/dev/null || stat -L -f "%z %m" -- "$p")"; fi; i=$((i+1)); done';

// The pane carries the terminal in its name: that is how the pane headers and the
// menu find it again, also after a restart.
const previewName = (terminal) => `Preview · ${terminal}`;

function short(path) {
  const h = home();
  return !path ? "" : path === h ? "~" : path.startsWith(h + "/") ? "~" + path.slice(h.length) : path;
}

// Whether the layout draws a header over its panes (see the pane mods).
function headed(node) {
  if (!node || node.hidden) return false;
  if (node.content?.tab && node.content.pane) return Boolean(node.content.pane.header);
  let children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter((child) => !child.hidden);
    children = [visible.find((child) => child.id === node.active) ?? visible[0]];
  }
  return children.some(headed);
}

// Text draws a tab as nothing: pad each to the next 4-column stop.
const untab = (text) => text.replace(/[^\t\n]*\t/g, (s) => s.slice(0, -1).padEnd(s.length - 1 - (s.length - 1) % 4 + 4));

// A message's code blocks, and its text cut where a paragraph names an image.
function splitMessage(item) {
  return splitFences(item.text).map((part) => {
    if (part.type === "code") return part;
    // Link definitions must stay with the text that uses them.
    const paragraphs = /^[ \t]{0,3}\[[^\]\n]+\]:/m.test(part.text) ? [part.text] : part.text.split(/\n[ \t]*\n/);
    return { type: "text", chunks: paragraphs.map((md) => ({ md, refs: imageNames(md) })) };
  });
}

export default class Preview extends View {
  init(_props, cx) {
    const given = props() ?? {};
    this.large = Boolean(given.image);
    this.natural = new Map(); // image url -> its size in pixels
    this.room = null; // the space there is for images
    if (this.large) {
      this.handle = cx.focus_handle(); // for Esc
      this.handle.focus();
      return;
    }
    this.terminal = given.terminal ?? null;
    this.scroll = ScrollHandle.new();
    this.log = null;
    this.process = null; // { pid, config }
    this.session = null;
    this.cwd = null;
    this.note = null; // what's wrong
    this.follow = true; // keep the newest message in view
    this.lastY = 0; // where the conversation was scrolled to
    this.first = null; // the oldest message drawn
    this.cache = new WeakMap(); // message -> its parts
    this.found = new Map(); // "cwd\nname" -> { path, v }, or null
    this.expanded = new Set();
    this.copied = null;
    this.wanted = null;
    this.busy = false;
    this.polled = 0;
    if (!this.terminal) this.note = "Open the preview from a Claude Code pane.";
    else if (this.terminal.includes("/")) this.note = "The preview reads Claude Code's log on this computer, so it can't show a terminal on another machine.";
    else if (!checking()) {
      this.note = "Reading the conversation…";
      cx.timer.every(TICK, (cx) => this.tick(cx));
      this.request(cx, { full: true });
    }
    if (this.terminal && !checking()) {
      cx.spawn(async (cx) => {
        for (const wait of [0, 50, 250, 1000]) {
          await cx.sleep(wait);
          if (this.claimName()) break;
        }
      });
    }
  }

  // Names the new pane, the one preview without a name. True once that's settled.
  claimName() {
    const mine = panes().filter((p) => p.mod === "preview");
    const unnamed = mine.filter((p) => !p.name);
    if (unnamed.length !== 1) return mine.some((p) => p.name === previewName(this.terminal));
    run("pane.rename", { pane: unnamed[0].pane, name: previewName(this.terminal) });
    return true;
  }

  // Whether the pane is on screen.
  shown() {
    if (window()?.visible === false) return false;
    const mine = panes().filter((p) => p.mod === "preview" && p.name === previewName(this.terminal));
    const tab = spaces().find((s) => s.active)?.tabs.find((t) => t.active);
    return !mine.length || !tab || mine.some((p) => p.tab === tab.id && (!tab.zoomed || p.zoomed));
  }

  tick(cx) {
    const shown = this.shown();
    const back = shown && this.wasShown === false;
    this.wasShown = shown;
    if (!shown) return;
    this.observe(cx); // the scrollbar may have been dragged
    // Another program in the terminal: claude restarted, or exited.
    const pid = terminals().find((t) => t.address === this.terminal)?.foreground?.pid;
    const moved = pid !== undefined && pid !== this.pid;
    this.pid = pid;
    if (back || moved || Date.now() - this.polled >= POLL) this.request(cx, { full: true });
  }

  // One read at a time; what is asked for meanwhile is done right after.
  request(cx, wanted) {
    this.wanted = { full: wanted.full || this.wanted?.full, older: wanted.older || this.wanted?.older };
    if (this.busy) return;
    this.busy = true;
    cx.spawn(async (cx) => {
      try {
        while (this.wanted) {
          const { full, older } = this.wanted;
          this.wanted = null;
          if (older) await this.showEarlier();
          await this.read(cx, full);
          await this.findImages();
          cx.notify();
          if (this.reveal !== undefined) this.scroll.scroll_to_item(this.reveal);
          else if (this.follow) this.toEnd();
          this.reveal = undefined;
          if (this.wanted && !this.wanted.older) await cx.sleep(SETTLE);
        }
      } catch (error) {
        this.note = `Couldn't read the conversation: ${error?.message ?? error}`;
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  // Which conversation the terminal holds. `full` asks which process runs there.
  // Returns what's wrong, if anything.
  async locate(full) {
    if (full || !this.process) {
      const got = await hc(["get", this.terminal, "--json"]);
      if (got.code !== 0) return "This terminal is closed.";
      const pid = JSON.parse(got.stdout).foreground?.pid;
      if (!Number.isInteger(pid) || pid <= 0) return "Claude Code isn't running in this terminal.";
      if (pid !== this.process?.pid) {
        const found = await exec("sh", ["-c", CONFIG, "sh", String(pid)]);
        this.process = { pid, config: found.stdout.split("\n")[0] || `${home()}/.claude` };
      }
    }
    const { pid, config } = this.process;
    const file = await readTextFile(`${config}/sessions/${pid}.json`);
    if (file === null) return "Claude Code isn't running in this terminal.";
    let session;
    try { session = JSON.parse(file); } catch { return this.note; } // being written
    const id = session.sessionId;
    if (typeof id !== "string" || !UUID.test(id)) return "The preview doesn't know how this Claude Code keeps its conversations.";
    this.cwd = session.cwd;
    if (id !== this.session) {
      // The folder is named after where claude started, which can differ from `cwd`.
      const found = await exec("find", ["-H", `${config}/projects`, "-mindepth", "2", "-maxdepth", "2", "-name", `${id}.jsonl`]);
      const path = found.stdout.split("\n")[0];
      this.open(path || null);
      this.session = path ? id : null;
      if (!path) return "No messages in this conversation yet.";
    }
    return null;
  }

  open(path) {
    this.watching?.pending.cancel();
    this.watching = null;
    this.path = path;
    this.log = path && new Log(async (from, length) => {
      const read = await exec("sh", ["-c", READ, "sh", path, String(from), String(length)]);
      if (read.code !== 0) throw new Error(read.stderr.trim() || "the log is gone");
      return parseRead(read.stdout);
    });
    this.first = null;
    this.follow = true;
    this.expanded.clear();
  }

  watch(cx) {
    const folder = this.path.slice(0, this.path.lastIndexOf("/"));
    if (this.watching?.folder === folder) return;
    const watching = (this.watching = { folder });
    cx.spawn(async (cx) => {
      try {
        while (this.watching === watching) {
          watching.pending = watchFolder(folder);
          const paths = await watching.pending;
          // A new log there can be the next conversation (/clear).
          if (this.watching === watching && paths.some((p) => p.endsWith(".jsonl")) && this.shown()) this.request(cx, {});
        }
      } catch {
        if (this.watching === watching) this.watching = null; // the poll still runs
      }
    });
  }

  async read(cx, full) {
    if (full) this.polled = Date.now();
    this.note = await this.locate(full);
    if (!this.log) return;
    this.watch(cx);
    this.observe(cx);
    this.log.pause = () => cx.sleep(0);
    await this.log.refresh();
  }

  async showEarlier() {
    if (!this.log) return;
    const at = () => this.log.items.findIndex((item) => item.id === this.first);
    for (let tries = 0; tries < 3 && at() < MORE && this.log.start; tries++) await this.log.earlier();
    const was = at(), next = Math.max(0, was - MORE);
    this.follow = false;
    this.first = this.log.items[next]?.id ?? null;
    // What was the first stays in view.
    this.reveal = was - next + Number(this.more());
  }

  // The messages drawn: the newest ones, from `first` on.
  visible() {
    const items = this.log?.items ?? [];
    let at = this.first === null ? -1 : items.findIndex((item) => item.id === this.first);
    if (at < 0 || (this.follow && items.length - at > MOST)) at = Math.max(0, items.length - SHOWN);
    this.first = items[at]?.id ?? null;
    return items.slice(at);
  }

  // Whether there are messages before the ones drawn.
  more() {
    return Boolean(this.log && (this.log.start > 0 || this.log.items[0]?.id !== this.first));
  }

  parts(item) {
    let found = this.cache.get(item);
    if (!found) this.cache.set(item, (found = splitMessage(item)));
    return found;
  }

  // Looks for the images the drawn messages name, all in one go.
  async findImages() {
    const items = this.visible().filter((item) => item.kind === "user" || item.kind === "assistant");
    const paths = this.log ? [...this.log.paths] : [];
    const lookups = new Map();
    items.forEach((item, i) => {
      for (const part of this.parts(item)) for (const chunk of part.chunks ?? []) for (const ref of chunk.refs) {
        for (const name of ref.url ? [] : [ref.name, ...(ref.words ?? [])]) {
          const key = `${item.cwd}\n${name}`;
          // The newest messages are looked at again: a file can appear or change.
          if (this.found.get(key) && i < items.length - 4) continue;
          if (this.found.has(key) && i < items.length - 8) continue;
          lookups.set(key, candidates(name, { cwd: item.cwd, home: home(), paths }));
        }
      }
    });
    const wanted = [...new Set([...lookups.values()].flat())];
    const stats = new Map();
    for (let from = 0; from < wanted.length; from += 200) {
      const batch = wanted.slice(from, from + 200);
      const result = await exec("sh", ["-c", STAT, "sh", ...batch]);
      for (const line of result.stdout.split("\n")) {
        const [i, size, mtime] = line.split(" ").map(Number);
        if (line && size > 0 && size <= BIGGEST) stats.set(batch[i], `${mtime}-${size}`);
      }
    }
    for (const [key, list] of lookups) {
      const path = list.find((p) => stats.has(p));
      this.found.set(key, path ? { path, v: stats.get(path) } : null);
    }
  }

  // Following stops when the reader scrolls up, and starts again at the end.
  // Content that grows below doesn't count: it moves nothing.
  observe(cx) {
    const y = this.scroll.offset().y, all = this.scroll.content_size().height;
    const atEnd = !all || y + this.scroll.viewport_size().height >= all - 24;
    const follow = atEnd || (this.follow && y >= this.lastY - 2);
    this.lastY = y;
    if (follow !== this.follow) { this.follow = follow; cx.notify(); }
  }

  toEnd() {
    // The last child is an empty one, after the messages.
    this.scroll.scroll_to_item(this.visible().length + Number(this.more()));
  }

  scrolled(cx) {
    if (this.settling) return;
    this.settling = true;
    cx.spawn(async (cx) => {
      await cx.sleep(60);
      this.settling = false;
      this.observe(cx);
    });
  }

  copy(key, code, cx) {
    cx.write_to_clipboard(code);
    this.copied = key;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(1500);
      if (this.copied === key) { this.copied = null; cx.notify(); }
    });
  }

  // Web addresses open as usual; a path only if the preview found an image there.
  link(url, item, cx) {
    if (/^https?:\/\//i.test(url)) return cx.open_url(url);
    const name = linkName(url);
    const found = name && this.found.get(`${item.cwd}\n${name}`);
    if (found) this.enlarge(found);
  }

  enlarge({ path, v }) {
    openOverlay({ mod: "preview", kind: "dialog", width: 0.85, height: 0.85, props: { image: path, v, name: short(path) } });
  }

  closePane() {
    const mine = panes().find((p) => p.mod === "preview" && p.name === previewName(this.terminal));
    if (mine) run("pane.close", { pane: mine.pane });
    else if (props().overlay) closeOverlay(props().overlay);
  }

  button(t, id, label, action) {
    return div().id(id).flex_none().px(8).py(2).rounded(5).text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); action(cx); })
      .child(label);
  }

  header(t) {
    return h_flex().flex_none().h(32).px(12).gap(8).items_center().border_b(1).border_color(t.border).text_size(12.5)
      .child(svg("mods/preview/preview.svg").size(14).flex_none().text_color(t.dim))
      .child(div().flex_none().font_medium().child("Preview"))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(short(this.cwd)))
      .child(div().id("preview-close").flex_none().p(3).rounded(4).text_color(t.dim)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip("Close preview")
        .on_click(() => this.closePane())
        .child(svg("mods/pane/close.svg").size(14)));
  }

  text(key, markdown, item) {
    return TextView.markdown(`md-${key}`, safeMarkdown(item.kind === "user" ? keepLines(markdown) : markdown))
      .selectable(true)
      .raw_html(false)
      .on_link_click((url, cx) => this.link(url, item, cx));
  }

  code(t, key, part) {
    const lines = part.code.split("\n");
    const cut = lines.length > CODE_LINES && !this.expanded.has(key);
    const shown = untab(cut ? lines.slice(0, CODE_LINES).join("\n") : part.code);
    // Longer than any run of backticks in the code, so nothing in it ends the block.
    const fence = "`".repeat((shown.match(/`+/g) ?? []).reduce((longest, run) => Math.max(longest, run.length + 1), 3));
    const code = TextView.markdown(`code-${key}`, `${fence}${part.lang.replace(/`/g, "")}\n${shown}\n${fence}`).selectable(true).raw_html(false).code_language(false);
    return v_flex().flex_none().min_w(0).gap(2)
      .child(h_flex().px(4).gap(8).items_center().text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().child(part.lang || "code"))
        .child(this.button(t, `copy-${key}`, this.copied === key ? "Copied" : "Copy", (cx) => this.copy(key, part.code, cx))))
      // Long lines scroll sideways. Both axes, so the wheel still scrolls the conversation.
      .child(div().relative().min_w(0)
        // The code is the scroll area's own child: only then does its width count.
        .child(h_flex().id(`scroll-${key}`).w_full().items_start().overflow_scroll()
          .child(div().flex_none().min_w_full().whitespace_nowrap().child(code)))
        .child(Scrollbar.horizontal(`scroll-${key}`).mode("hover").absolute().inset_0()))
      .when(cut, (el) => el.child(h_flex()
        .child(this.button(t, `all-${key}`, `Show all ${lines.length} lines`, (cx) => { this.expanded.add(key); cx.notify(); }))));
  }

  // Mods can't tell an image to keep its shape in a box, so it gets its exact
  // size. A hidden, unlimited copy takes the natural one first.
  sized(key, url, width, height) {
    const natural = this.natural.get(url);
    if (!natural) {
      return div().flex_none().w(0).h(0).overflow_hidden()
        .child(h_flex().id(`probe-${key}`).absolute().items_start()
          .on_size_change((size, cx) => { if (size.width && size.height) { this.natural.set(url, size); cx.notify(); } })
          .child(image(url).flex_none()));
    }
    const scale = Math.min(1, width / natural.width, height / natural.height);
    return image(url).flex_none()
      .w(Math.max(1, Math.round(natural.width * scale))).h(Math.max(1, Math.round(natural.height * scale)));
  }

  picture(t, key, picture, width) {
    if (picture.url) {
      // Herdr has no way to fetch it here, and nothing is fetched unasked anyway.
      return h_flex().flex_none().min_w(0).gap(8).items_center().text_size(11.5).text_color(t.dim)
        .child(div().min_w(0).truncate().child(`Web image: ${picture.url.replace(/^https?:\/\//i, "")}`))
        .child(this.button(t, `web-${key}`, "Open in browser", (cx) => cx.open_url(picture.url)));
    }
    return v_flex().flex_none().min_w(0).gap(3).items_start()
      .child(div().w_full().truncate().text_size(11).text_color(t.dim).child(short(picture.path)))
      .child(div().id(`img-${key}`).flex_none().cursor_pointer()
        .on_click(() => this.enlarge(picture))
        .child(this.sized(key, `${fileUrl(picture.path)}?v=${picture.v}`, width, 220)));
  }

  // The images a paragraph names that are there to show.
  pictures(item, ref) {
    if (ref.url) return [{ url: ref.url }];
    const one = this.found.get(`${item.cwd}\n${ref.name}`);
    return one ? [one] : (ref.words ?? []).map((word) => this.found.get(`${item.cwd}\n${word}`)).filter(Boolean);
  }

  body(t, item) {
    const out = [], seen = new Set();
    const width = (this.room?.width ?? 400) - (item.kind === "user" ? 22 : 0);
    this.parts(item).forEach((part, p) => {
      const key = `${item.id}-${p}`;
      if (part.type === "code") return out.push(this.code(t, key, part));
      let text = [], pictures = [];
      part.chunks.forEach((chunk, c) => {
        text.push(chunk.md);
        for (const picture of chunk.refs.flatMap((ref) => this.pictures(item, ref))) {
          const id = picture.url ?? picture.path;
          if (!seen.has(id)) { seen.add(id); pictures.push(picture); }
        }
        const next = part.chunks[c + 1];
        // An indented paragraph goes with what is above: alone it would be code.
        if (next && (!pictures.length || /^[ \t]/.test(next.md))) return;
        out.push(this.text(`${key}-${c}`, text.join("\n\n"), item));
        pictures.forEach((picture, n) => out.push(this.picture(t, `${key}-${c}-${n}`, picture, width)));
        text = [];
        pictures = [];
      });
    });
    return out;
  }

  message(t, item) {
    if (item.kind === "tools" || item.kind === "note") {
      return div().flex_none().min_w(0).mx(14).text_size(11.5).text_color(t.dim)
        .child(item.kind === "tools" ? toolSummary(item.uses) : item.text);
    }
    return v_flex().id(`message-${item.id}`).flex_none().min_w(0).mx(14).gap(8)
      .when(item.kind === "user", (el) => el.px(11).py(8).rounded(8).bg(t.raised))
      // Images and Markdown can grow after they're first drawn.
      .on_size_change((_size, cx) => { if (this.follow) { this.toEnd(); cx.notify(); } })
      .children(this.body(t, item));
  }

  conversation(t) {
    const items = this.visible();
    return v_flex().relative().flex_1().min_h(0)
      // Both axes, though nothing is wider: else a sideways wheel over code moves the list.
      // The space at the bottom is the gap before the last, empty child, and the
      // rows have their own side margins: padding here would scroll sideways.
      .child(v_flex().id("preview-messages").flex_1().min_h(0).pt(12).gap(12)
        .overflow_scroll().track_scroll(this.scroll)
        .on_size_change((size, cx) => { this.room = { width: size.width - 28 }; cx.notify(); })
        .on_scroll_wheel((_e, cx) => this.scrolled(cx))
        .when(this.more(), (el) => el.child(h_flex().flex_none().mx(14).justify_center()
          .child(this.button(t, "preview-earlier", "Show earlier", (cx) => this.request(cx, { older: true })))))
        .children(items.map((item) => this.message(t, item)))
        .child(div().flex_none().h(1)))
      .child(Scrollbar.vertical("preview-messages").mode("hover").absolute().inset_0())
      .when(!this.follow, (el) => el.child(h_flex().absolute().left(0).right(0).bottom(10).justify_center()
        .child(div().id("preview-latest").px(10).py(4).rounded(12).border(1).border_color(t.border).bg(t.popover)
          .text_size(11.5).cursor_pointer().hover((s) => s.bg(t.raised))
          .on_click((_e, cx) => { this.follow = true; this.first = null; cx.notify(); this.toEnd(); })
          .child("Jump to latest"))));
  }

  largeView(t) {
    const { image: path, v, name, overlay } = props();
    const room = this.room;
    return v_flex().id("preview-view").track_focus(this.handle)
      .on_key_down((e, cx) => { if (e.key === "escape") { closeOverlay(overlay); cx.stop_propagation(); } })
      .size_full().p(12).gap(10).rounded(8).bg(t.popover).text_color(t.foreground)
      .child(h_flex().flex_none().gap(8).items_center().text_size(12.5)
        .child(div().flex_1().min_w(0).truncate().child(name ?? path))
        .child(this.button(t, "preview-external", "Open in default app", () => openFile(path)))
        .child(this.button(t, "preview-dismiss", "Close", () => closeOverlay(overlay))))
      .child(div().id("preview-large").flex_1().min_h(0).overflow_hidden().flex().items_center().justify_center()
        .on_size_change((size, cx) => { this.room = size; cx.notify(); })
        .when(Boolean(room), (el) => el.child(this.sized("large", `${fileUrl(path)}?v=${v}`, room.width, room.height))));
  }

  render() {
    const t = theme();
    if (this.large) return this.largeView(t);
    const s = settings();
    const items = this.log?.items.length;
    const status = this.note ?? (this.log?.unknown
      ? "The preview doesn't recognise the format of this conversation's log."
      : "No messages in this conversation yet.");
    return v_flex().id("preview").size_full().min_h(0).bg(t.background).text_color(t.foreground)
      .text_size(s.ui_font_size || 13)
      .when(!headed(layout()) || Boolean(props().overlay), (el) => el.child(this.header(t)))
      .when(Boolean(items && this.note), (el) => el.child(div().flex_none().px(14).py(6).text_size(11.5).text_color(t.dim).border_b(1).border_color(t.border).child(this.note)))
      .child(items
        ? this.conversation(t)
        : div().flex_1().min_h(0).flex().items_center().justify_center().p(24)
          .child(div().max_w(360).text_center().text_color(t.dim).child(status)));
  }
}
