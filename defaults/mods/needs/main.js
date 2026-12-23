// "Needs you": what lead agents asked with `herdr-app needs`, for the shown
// space. Answers stay drafts until Send, which pastes them into each lead's
// terminal as one message. This mod writes only the *.reply.json files.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { spaces, agents, focused, exec, readTextFile, writeTextFile, theme, window, props, checking } from "herdr";
import { needsDir, readItems, parse, stateOf, placer, follow } from "./needs.js";
import { draftOf, answered, ready, message, sendProblem, isImage, isAbsolute, fileName, fileUrl, ago } from "./answers.js";
import { formatted } from "./text.js";

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();
const SEND_LIMIT = 100_000; // one argument of `hc send`
const HISTORY = 30;

// Items being sent, shared by the copies of this mod so none sends one twice.
const sending = globalThis[Symbol.for("herdr.needs.sending")] ??= new Map();

export default class Needs extends View {
  init(_props, cx) {
    this.entries = []; // [{ item, reply }]
    this.loaded = false;
    this.pending = {}; // id -> changes to its reply not yet on disk
    this.writing = new Set();
    this.writes = 0;
    this.inputs = new Map(); // id -> the free answer's text state
    this.lead = {}; // space -> the terminal last focused there
    this.opened = new Set(); // unfolded parts
    this.everyone = null; // the space showing all its agents' items
    this.busy = false;
    this.problems = [];
    if (checking()) return;
    follow(cx, (cx) => this.load(cx));
    cx.timer.every(30000, (cx) => { if (window()?.visible) cx.notify(); });
  }

  async load(cx) {
    // A change saved while reading is in neither the result nor `pending`: read again.
    let entries, writes;
    do { writes = this.writes; entries = await readItems(); } while (writes !== this.writes);
    for (const { item, reply } of entries) for (const change of this.pending[item.id] ?? []) change(reply);
    this.entries = entries;
    this.loaded = true;
    this.syncInputs();
    cx.notify();
  }

  entry(id) { return this.entries.find((e) => e.item.id === id); }

  // A text field for each open item, holding its draft.
  syncInputs() {
    const open = new Map(this.entries.filter((e) => stateOf(e) === "open").map((e) => [e.item.id, e]));
    for (const [id, input] of this.inputs) if (!open.has(id)) { input.release(); this.inputs.delete(id); }
    for (const [id, entry] of open) {
      const text = draftOf(entry).text;
      let input = this.inputs.get(id);
      if (!input) {
        const placeholder = entry.item.options.length ? "Add a note, or answer in your own words" : "Your answer";
        input = TextareaState.new({ value: text, placeholder });
        input.set_auto_grow(1, 8);
        input.on("change", (_e, cx) => {
          const entry = this.entry(id);
          // Also fires for `set_value`, which changes nothing here.
          if (entry && input.value() !== draftOf(entry).text) this.draft(entry, { text: input.value() }, cx);
        });
        this.inputs.set(id, input);
      } else if (!this.pending[id]?.length && input.value() !== text) input.set_value(text);
    }
  }

  // Changes a reply: on screen at once, then on disk, over what is there now.
  change(id, change, cx) {
    const entry = this.entry(id);
    if (!entry) return;
    change(entry.reply);
    (this.pending[id] ??= []).push(change);
    cx.notify();
    if (this.writing.has(id)) return;
    this.writing.add(id);
    cx.spawn(async (cx) => {
      const path = `${needsDir()}/${id}.reply.json`;
      try {
        for (let failed = 0; this.pending[id].length;) {
          const count = this.pending[id].length, before = await readTextFile(path);
          const reply = parse(before) ?? {};
          for (const change of this.pending[id].slice(0, count)) change(reply);
          try {
            await writeTextFile(path, JSON.stringify(reply), before);
            this.pending[id].splice(0, count);
            this.writes++;
          } catch (e) { if (++failed > 3) throw e; }
        }
      } catch (e) {
        this.problems = [`Couldn't save your answer: ${e.message ?? e}`];
        cx.notify();
      } finally { this.writing.delete(id); }
    });
  }

  draft(entry, patch, cx) {
    if (stateOf(entry) !== "open") return;
    const { picked, text } = { ...draftOf(entry), ...patch };
    const draft = picked.length || text ? { rev: entry.item.rev, picked, text } : undefined;
    this.problems = [];
    this.change(entry.item.id, (reply) => { reply.draft = draft; }, cx);
  }

  pick(entry, label, cx) {
    const { picked } = draftOf(entry);
    const has = picked.includes(label);
    const next = !entry.item.multi ? (has ? [] : [label])
      : entry.item.options.map((o) => o.label).filter((l) => l === label ? !has : picked.includes(l));
    this.draft(entry, { picked: next }, cx);
  }

  clear(entry, cx) {
    this.draft(entry, { picked: [], text: "" }, cx);
    this.inputs.get(entry.item.id)?.set_value("");
  }

  // One message per lead, with its answered items only.
  send(ids, cx) {
    if (this.busy) return;
    this.busy = true;
    this.problems = [];
    cx.notify();
    cx.spawn(async (cx) => {
      const held = [];
      try {
        // As things are now: the lead may have changed or closed one meanwhile.
        await this.load(cx);
        const place = placer(), leads = new Map(), problems = [];
        for (const id of ids) {
          const entry = this.entry(id);
          if (!entry || !ready(entry) || Date.now() - (sending.get(id) ?? 0) < 130_000) continue;
          const { terminal } = entry.item;
          if (place(entry.item).gone || !/^t[0-9a-z]+$/i.test(terminal)) {
            problems.push(`Not sent: ${this.who(entry.item)}'s terminal is gone.`);
            continue;
          }
          sending.set(id, Date.now());
          held.push(id);
          if (!leads.has(terminal)) leads.set(terminal, []);
          leads.get(terminal).push({ item: entry.item, ...draftOf(entry) });
        }
        for (const [terminal, list] of leads) {
          const who = this.who(list[0].item), text = message(list);
          if (text.length > SEND_LIMIT) { problems.push(`Not sent to ${who}: too long for one message, so shorten an answer.`); continue; }
          try {
            // Longer than the default: `hc send` waits while you're typing in that terminal.
            const result = await exec("hc", ["send", "--json", "--", terminal, text], { timeout: 120_000 });
            if (result.code !== 0) { problems.push(sendProblem(result, who)); continue; }
          } catch (e) {
            problems.push(`No answer from hc for ${who}: check its terminal before sending again (${e.message ?? e}).`);
            continue;
          }
          const at = Date.now();
          for (const { item, picked, text } of list) {
            this.change(item.id, (reply) => { reply.sent = { rev: item.rev, at, picked, text }; delete reply.draft; }, cx);
          }
        }
        this.problems = problems;
      } finally {
        for (const id of held) sending.delete(id);
        this.busy = false;
        this.syncInputs();
        cx.notify();
      }
    });
  }

  open(path, cx) {
    if (!isAbsolute(path)) return;
    cx.spawn(async (cx) => {
      try {
        const os = window()?.platform;
        // In the background: a viewer may stay open as long as xdg-open does.
        const result = os === "windows" ? await exec("explorer", [path]) : os === "macos" ? await exec("open", [path])
          : await exec("sh", ["-c", 'xdg-open "$1" >/dev/null 2>&1 &', "sh", path]);
        if (os !== "windows" && result.code !== 0) throw new Error(result.stderr.trim());
      } catch (e) {
        this.problems = [`Couldn't open ${fileName(path)}: ${e.message ?? e}`];
        cx.notify();
      }
    });
  }

  who(item) {
    const agent = agents().find((a) => a.address === item.terminal);
    return agent?.pane_name || clean(agent?.title) || agent?.program?.name || item.from || item.terminal;
  }

  link(t, id, label, action) {
    return div().id(id).flex_none().text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => action(cx)).child(label);
  }

  tag(t, label, color = t.muted) {
    return div().flex_none().px(5).rounded(4).border(1).border_color(t.border).text_size(10).text_color(color).child(label);
  }

  option(t, entry, option, index, draft) {
    const { item } = entry, on = draft.picked.includes(option.label), round = item.multi ? 3 : 7;
    return h_flex().id(`needs-option-${item.id}-${index}`).w_full().px(9).py(6).gap(9).items_start().rounded(7)
      .border(1).border_color(on ? t.accent : t.border).when(on, (el) => el.bg(t.selected))
      .when(!entry.gone, (el) => el.cursor_pointer().on_click((_e, cx) => this.pick(this.entry(item.id), option.label, cx))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover))))
      .child(div().size(14).mt(2).flex_none().rounded(round).border(1).border_color(on ? t.accent : t.input)
        .flex().items_center().justify_center()
        .when(on, (el) => el.child(div().size(8).rounded(item.multi ? 2 : 4).bg(t.accent))))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().w_full().gap(6).items_start()
          .child(div().flex_1().min_w(0).child(option.label))
          .when(item.recommend.includes(option.label), (el) => el.child(this.tag(t, "Recommended", t.accent))))
        .when(Boolean(option.about), (el) => el.child(div().w_full().text_size(12).text_color(t.muted).child(option.about))));
  }

  files(t, item) {
    return v_flex().w_full().gap(6).items_start().children(item.files.map((path, i) => v_flex().w_full().gap(4).items_start()
      .when(isImage(path) && isAbsolute(path), (el) => el.child(div().id(`needs-image-${item.id}-${i}`).max_w_full().cursor_pointer()
        .rounded(6).overflow_hidden().border(1).border_color(t.border).on_click((_e, cx) => this.open(path, cx))
        // `v`: loaded again once the agent changes the item.
        .child(image(`${fileUrl(path)}?v=${item.updated_at}`).max_w_full().max_h(180))))
      .child(div().id(`needs-file-${item.id}-${i}`).max_w_full().truncate().text_size(12).text_color(t.accent).cursor_pointer()
        .tooltip(path).on_click((_e, cx) => this.open(path, cx)).child(fileName(path)))));
  }

  head(t, entry, labelled) {
    const { item, gone } = entry;
    return v_flex().w_full().gap(3)
      .child(h_flex().w_full().gap(8).items_start()
        .child(div().flex_1().min_w(0).font_semibold().child(item.title))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(item.updated_at))))
      .when(labelled || gone || item.kind === "review", (el) => el.child(h_flex().w_full().gap(6).items_center().text_size(11)
        .when(item.kind === "review", (el) => el.child(this.tag(t, "Review")))
        .when(labelled, (el) => el.child(div().min_w(0).truncate().text_color(t.dim).child(this.who(item))))
        .when(gone, (el) => el.child(div().flex_none().text_color(t.blocked).child("its terminal is gone")))));
  }

  box(t, id) {
    return v_flex().id(id).w_full().flex_none().gap(8).p(11).rounded(9).border(1).border_color(t.border).bg(t.surface);
  }

  // An open item. Once its terminal is gone there is nobody to answer.
  card(t, entry, labelled) {
    const { item, gone } = entry, draft = draftOf(entry), input = gone ? null : this.inputs.get(item.id);
    return this.box(t, `needs-${item.id}`)
      .child(this.head(t, entry, labelled))
      .when(Boolean(item.question), (el) => el.child(div().w_full().min_w(0).child(formatted(`needs-question-${item.id}`, item.question))))
      .when(item.options.length > 0, (el) => el.child(v_flex().w_full().gap(5)
        .children(item.options.map((option, i) => this.option(t, entry, option, i, draft)))))
      .when(item.files.length > 0, (el) => el.child(this.files(t, item)))
      .when(Boolean(input), (el) => el.child(Textarea.new(input).w_full().px(9).py(6).rounded(7)
        .border(1).border_color(draft.text ? t.accent : t.border).bg(t.background)))
      .when(gone && Boolean(draft.text), (el) => el.child(div().w_full().min_w(0).text_size(12).text_color(t.muted).child(draft.text)))
      .when(!gone && draft.stale && answered(draft), (el) => el.child(h_flex().w_full().gap(8).items_start()
        .child(div().flex_1().min_w(0).text_size(12).text_color(t.blocked).child("The agent changed this after you answered."))
        .child(this.link(t, `needs-keep-${item.id}`, "Keep my answer", (cx) => this.draft(this.entry(item.id), {}, cx)))))
      .child(h_flex().w_full().justify_end().gap(12)
        .when(!gone && answered(draft), (el) => el.child(this.link(t, `needs-clear-${item.id}`, "Clear", (cx) => this.clear(this.entry(item.id), cx))))
        .child(this.link(t, `needs-dismiss-${item.id}`, "Dismiss", (cx) => this.change(item.id, (reply) => { reply.dismissed_at = Date.now(); }, cx))));
  }

  // A sent or closed item: what was asked and what became of it.
  past(t, entry, labelled) {
    const { item, reply, state } = entry;
    const sent = reply.sent, said = item.answer || (sent && [...sent.picked ?? [], sent.text].filter(Boolean).join("; "));
    const dismissed = !item.closed_at && Boolean(reply.dismissed_at);
    const since = state === "answered" && ago(sent.at);
    const how = since ? `Sent ${since === "now" ? "just now" : `${since} ago`}, not closed yet` : dismissed ? "Dismissed" : "Closed by the agent";
    return this.box(t, `needs-${item.id}`).gap(4)
      .child(this.head(t, entry, labelled))
      .when(Boolean(said), (el) => el.child(div().w_full().min_w(0).max_h(51).overflow_hidden().text_size(12).line_height("17px").text_color(t.muted).child(said)))
      .child(h_flex().w_full().gap(12).items_center()
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).child(how))
        .when(state === "answered", (el) => el.child(this.link(t, `needs-dismiss-${item.id}`, "Dismiss",
          (cx) => this.change(item.id, (reply) => { reply.dismissed_at = Date.now(); }, cx))))
        .when(dismissed, (el) => el.child(this.link(t, `needs-restore-${item.id}`, "Restore", (cx) => {
          this.change(item.id, (reply) => { delete reply.dismissed_at; }, cx);
          this.syncInputs();
        }))));
  }

  fold(t, id, title, list, draw) {
    if (!list.length) return [];
    const open = this.opened.has(id);
    const head = h_flex().id(`needs-fold-${id}`).w_full().flex_none().py(4).gap(6).items_center().text_size(11.5).font_medium()
      .text_color(t.dim).cursor_pointer().hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => { open ? this.opened.delete(id) : this.opened.add(id); cx.notify(); })
      .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11))
      .child(`${title} ${list.length}`);
    return open ? [head, ...list.map(draw)] : [head];
  }

  render(cx) {
    const t = theme(), bare = props()?.bare === true;
    const all = spaces(), space = all.find((s) => s.active), f = focused();
    const terminal = f?.agent ?? f?.terminal;
    // Focusing another agent goes back to showing just its items.
    if (space && terminal && this.lead[space.id] !== terminal) { this.lead[space.id] = terminal; this.everyone = null; }
    const lead = this.lead[space?.id], place = placer();
    const entries = this.entries.map((entry) => ({ ...entry, ...place(entry.item), state: stateOf(entry) }));
    const here = entries.filter((e) => e.space === space?.id);
    // The focused lead's own items when it has open ones, else everyone's here.
    const own = this.everyone !== space?.id && here.some((e) => e.state === "open" && e.item.terminal === lead);
    const view = own ? here.filter((e) => e.item.terminal === lead) : here;
    const of = (state) => view.filter((e) => e.state === state);
    const open = of("open"), others = here.filter((e) => e.state === "open").length - open.length;
    const sent = of("answered").sort((a, b) => b.reply.sent.at - a.reply.sent.at);
    const closedAt = (e) => e.item.closed_at ?? e.reply.dismissed_at;
    const closed = of("closed").sort((a, b) => closedAt(b) - closedAt(a)).slice(0, HISTORY);
    // Asked in a space that no longer exists, or in none.
    const adrift = entries.filter((e) => e.state !== "closed" && !all.some((s) => s.id === e.space));
    const toSend = [...open, ...adrift].filter((e) => !e.gone && ready(e)).map((e) => e.item.id);
    const labelled = !own;
    const empty = this.loaded && !open.length && !sent.length && !closed.length && !adrift.length;

    return v_flex().id("needs").size_full().min_h(0).overflow_hidden().text_color(t.foreground).text_size(13)
      .when(!bare, (el) => el.rounded(10).bg(t.background).border(1).border_color(t.border))
      .child(h_flex().h(bare ? 32 : 42).flex_none().px(14).gap(8).items_center()
        .when(bare, (el) => el.text_size(12.5))
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child((bare ? div().font_medium() : div().font_semibold()).child("Needs you"))
        .when(open.length > 0, (el) => el.child(this.tag(t, `${open.length} open`))))
      .child(v_flex().id("needs-list").flex_1().min_h(0).px(10).pb(10).gap(8).overflow_y_scrollbar()
        .when(empty, (el) => el.child(div().w_full().px(4).text_color(t.dim).child("Nothing needs you here.")))
        .children(open.map((e) => this.card(t, e, labelled)))
        .when(others > 0, (el) => el.child(this.link(t, "needs-everyone", `${others} more from other agents in this space`,
          (cx) => { this.everyone = space.id; cx.notify(); })))
        .children(adrift.length ? [div().w_full().flex_none().pt(4).text_size(11.5).font_medium().text_color(t.dim).child("Not in any space")] : [])
        .children(adrift.map((e) => e.state === "open" ? this.card(t, e, true) : this.past(t, e, true)))
        .children(this.fold(t, "sent", "Sent", sent, (e) => this.past(t, e, labelled)))
        .children(this.fold(t, "history", "History", closed, (e) => this.past(t, e, labelled))))
      .when(toSend.length > 0 || this.busy || this.problems.length > 0, (el) => el.child(v_flex().w_full().flex_none().p(10).gap(6)
        .border_t(1).border_color(t.border)
        .children(this.problems.map((problem) => div().w_full().text_size(12).text_color(t.blocked).child(problem)))
        .when(toSend.length > 0 || this.busy, (el) => el.child(div().id("needs-send").w_full().h(32).flex().items_center().justify_center()
          .rounded(8).bg(t.solid).text_color(t.solid_foreground).font_medium().cursor_pointer()
          .when(this.busy, (el) => el.opacity(0.6)).hover((s) => s.opacity(this.busy ? 0.6 : 0.88))
          .on_click((_e, cx) => this.send(toSend, cx))
          .child(this.busy ? "Sending…" : `Send ${toSend.length} ${toSend.length === 1 ? "answer" : "answers"}`)))));
  }
}
