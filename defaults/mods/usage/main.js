// Agent usage: a card per account with how much of each limit is used and when
// it resets. Adapters (`herdr-app usage claude` as Claude Code's status line,
// `usage put`) write the records; this reads them with `herdr-app usage ls`.
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { appHome, checking, closeOverlay, exec, knownAgents, props, readTextFile, setShared, settings, shared, theme, watchFolder, window } from "herdr";

const SNIPPET = '"statusLine": { "type": "command", "command": "herdr-app usage claude" }';
const WARN = 80, OLD = 10 * 60;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function span(seconds) {
  const minutes = Math.floor(seconds / 60);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  return hours % 24 ? `${Math.floor(hours / 24)} d ${hours % 24} h` : `${hours / 24} d`;
}

// The time of day; another day says which (within a week by name, else by date).
function clock(at, now) {
  const d = new Date(at * 1000), two = n => String(n).padStart(2, "0");
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === new Date(now * 1000).toDateString()) return time;
  return at - now < 6 * 86400 ? `${DAYS[d.getDay()]} ${time}` : `${d.getDate()} ${MONTHS[d.getMonth()]} ${time}`;
}

// A limit whose reset time has passed starts over, whatever was last read.
function reading(limit, now) {
  if (limit.resets_at <= now) return { percent: 0, when: "reset" };
  return { percent: Math.round(limit.used_percent), when: `resets in ${span(limit.resets_at - now)} · ${clock(limit.resets_at, now)}` };
}

const keyOf = account => `${account.vendor}.${account.account}`;
const nameOf = account => account.custom_name ?? account.name;

export default class Usage extends View {
  init(_props, cx) {
    this.accounts = null; this.folder = null; this.error = ""; this.icons = {};
    this.editing = null; this.hovered = null; this.showHidden = false; this.copied = false;
    this.input = InputState.new({ placeholder: "Name" });
    this.input.on("submit", (_e, cx) => this.save(cx));
    this.input.on("blur", (_e, cx) => this.save(cx));
    // The sidebar's button closes the window by this.
    this.overlay = props()?.overlay ?? null;
    if (this.overlay && !checking()) setShared("usage.window", this.overlay);
    this.load(cx);
    cx.spawn(async (cx) => {
      try {
        for (const agent of await knownAgents()) this.icons[agent.key] = agent;
        cx.notify();
      } catch {}
    });
    cx.timer.every(30000, cx => this.tick(cx));
  }

  close() {
    this.unwatch();
    if (this.overlay && shared("usage.window") === this.overlay) setShared("usage.window", null);
  }

  load(cx) {
    if (this.loading) { this.again = true; return; }
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        do { this.again = false; await this.read(); } while (this.again);
      } finally {
        this.loading = false;
      }
      this.watch(cx);
      cx.notify();
    });
  }

  async read() {
    try {
      const result = await exec("herdr-app", ["usage", "ls"]);
      if (result.code !== 0) throw new Error(result.stderr.trim() || `herdr-app usage ls ended with ${result.code}`);
      const data = JSON.parse(result.stdout);
      this.folder = data.folder; this.accounts = data.accounts; this.error = "";
      for (const account of this.accounts) await this.findIcon(account.vendor);
    } catch (error) {
      this.error = String(error?.message ?? error);
    }
  }

  // A vendor outside the agent list (a local AI) has its program icon, else the generic agent's.
  async findIcon(vendor) {
    if (this.icons[vendor]) return;
    const icon = `icons/${vendor}.svg`;
    const found = await readTextFile(`${appHome()}/${icon}`).catch(() => null);
    this.icons[vendor] ??= { icon: found === null ? "icons/agent.svg" : icon, tint: true };
  }

  // If watching fails, the timer reads instead and tries again.
  watch(cx) {
    if (this.watching || !this.folder || window()?.visible === false) return;
    const watching = {};
    this.watching = watching;
    cx.spawn(async (cx) => {
      try {
        while (this.watching === watching) {
          watching.pending = watchFolder(this.folder);
          const paths = await watching.pending;
          if (paths.length && this.watching === watching) this.load(cx);
        }
      } catch {
        if (this.watching === watching) this.watching = null;
      }
    });
  }

  unwatch() {
    this.watching?.pending?.cancel();
    this.watching = null;
  }

  // The countdowns move on; nothing is read or watched while the window is hidden.
  tick(cx) {
    if (window()?.visible === false) { this.unwatch(); this.away = true; return; }
    if (this.away || !this.watching) this.load(cx);
    this.away = false;
    cx.notify();
  }

  act(args, cx) {
    cx.spawn(async (cx) => {
      try {
        const result = await exec("herdr-app", ["usage", ...args]);
        if (result.code !== 0) throw new Error(result.stderr.trim());
        this.load(cx);
      } catch (error) {
        this.error = String(error?.message ?? error);
        cx.notify();
      }
    });
  }

  rename(account, cx) {
    this.editing = account;
    this.input.set_value(nameOf(account));
    this.input.set_selected_range({ start: 0, end: nameOf(account).length });
    this.input.focus();
    cx.notify();
  }

  // Enter and a click elsewhere save; the default name, or nothing, stores no name.
  save(cx) {
    const account = this.editing;
    if (!account) return;
    this.editing = null;
    const typed = this.input.value().trim(), name = typed === account.name ? "" : typed;
    this.input.blur();
    if (name !== (account.custom_name ?? "")) this.act(["name", account.vendor, account.account, name], cx);
    cx.notify();
  }

  cancel(cx) {
    this.editing = null;
    this.input.blur();
    cx.notify();
  }

  // Keeps a press on a control from dragging the window.
  control(el) {
    return el.cursor_pointer().on_mouse_down("left", (_e, cx) => cx.stop_propagation());
  }

  link(t, id, text, action) {
    return this.control(div().id(id).flex_none().text_size(11).text_color(t.dim).hover(s => s.text_color(t.foreground)))
      .on_click(action).child(text);
  }

  vendorIcon(t, vendor) {
    const program = this.icons[vendor];
    if (!program) return div().size(16).flex_none();
    return (program.tint ? svg(program.icon).text_color(t.foreground) : image(program.icon)).size(16).flex_none();
  }

  limit(t, limit, now) {
    const { percent, when } = reading(limit, now);
    const warn = percent >= WARN;
    return v_flex().gap(4)
      .child(h_flex().gap(8).items_center().justify_between().text_size(12)
        .child(div().min_w(0).truncate().text_color(t.muted).child(limit.label))
        .child(div().flex_none().text_color(warn ? t.working : t.foreground).when(warn, el => el.font_semibold()).child(`${percent}%`)))
      .child(div().h(5).w_full().rounded(3).bg(t.hover)
        .child(div().h_full().rounded(3).w(`${percent}%`).bg(warn ? t.working : t.accent)))
      .child(div().text_size(11).text_color(t.dim).child(when));
  }

  header(t, account, now) {
    const key = keyOf(account), age = now - account.at;
    const name = this.editing && keyOf(this.editing) === key
      ? this.control(div().flex_1().min_w(0).cursor_text())
        .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.cancel(cx); } })
        .child(Input.new(this.input).h(22).px(6).items_center().rounded(5).border(1).border_color(t.accent).bg(t.background).text_size(12.5).text_color(t.foreground))
      : h_flex().flex_1().min_w(0).child(this.control(div().id(`usage-name-${key}`).min_w(0).truncate().text_size(13).font_semibold())
        .tooltip("Click to rename").on_click((_e, cx) => this.rename(account, cx)).child(nameOf(account)));
    return h_flex().h(22).gap(8).items_center()
      .child(this.vendorIcon(t, account.vendor))
      .child(name)
      .when(age > OLD, el => el.child(div().flex_none().text_size(11).text_color(t.dim).child(`as of ${span(age)} ago`)))
      .when(Boolean(account.hidden) || this.hovered === key, el => el.child(this.link(t, `usage-hide-${key}`, account.hidden ? "Unhide" : "Hide",
        (_e, cx) => this.act([account.hidden ? "show" : "hide", account.vendor, account.account], cx))));
  }

  card(t, account, now) {
    const key = keyOf(account);
    return v_flex().id(`usage-${key}`).px(14).py(11).gap(9).border_t(1).border_color(t.border)
      .when(Boolean(account.hidden), el => el.opacity(0.6))
      .on_hover((over, cx) => { this.hovered = over ? key : this.hovered === key ? null : this.hovered; cx.notify(); })
      .child(this.header(t, account, now))
      .children(account.limits.map(limit => this.limit(t, limit, now)))
      .children((account.notes ?? []).map(note => div().text_size(12).text_color(t.muted).child(note)))
      .when(!account.limits.length && !account.notes?.length, el => el.child(div().text_size(12).text_color(t.dim).child("No limits reported.")));
  }

  // Nothing recorded yet: how to have Claude Code record it. Its settings file stays the person's to edit.
  setup(t) {
    const text = value => div().text_size(12).line_height("18px").text_color(t.muted).child(value);
    return v_flex().px(14).py(12).gap(9).border_t(1).border_color(t.border)
      .child(div().text_size(13).font_semibold().child("No usage recorded yet"))
      .child(text("Claude Code can record it after each reply. Add this to ~/.claude/settings.json (another account: the settings.json in its config folder):"))
      .child(div().p(9).rounded(6).bg(t.background).border(1).border_color(t.border)
        .font_family(settings().font_family).text_size(11.5).line_height("17px").child(SNIPPET))
      .child(h_flex().gap(10).items_center().justify_between()
        .child(text("It takes the place of a status line you already have.").flex_1().min_w(0))
        .child(this.control(h_flex().id("usage-copy").flex_none().h(26).px(11).items_center().rounded(7).border(1).border_color(t.input).bg(t.raised).text_size(12))
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => { cx.write_to_clipboard(SNIPPET); this.copied = true; cx.notify(); })
          .child(this.copied ? "Copied" : "Copy")))
      .child(div().text_size(11).line_height("16px").text_color(t.dim).child("Claude.ai Pro and Max report limits, from the first reply on."));
  }

  body(t, now) {
    const message = text => div().px(14).py(12).border_t(1).border_color(t.border).text_size(12).line_height("18px").text_color(t.muted).child(text);
    const error = this.error ? message(`Can't read usage: ${this.error}`).text_color(t.blocked) : null;
    if (!this.accounts) return v_flex().child(error ?? message("Reading…"));
    if (!this.accounts.length) return v_flex().when(Boolean(error), el => el.child(error)).child(this.setup(t));
    const hidden = this.accounts.filter(a => a.hidden).length;
    const shown = this.accounts.filter(a => this.showHidden || !a.hidden);
    return v_flex()
      .when(Boolean(error), el => el.child(error))
      .child(v_flex().id("usage-accounts").max_h(520).overflow_y_scrollbar().mode("hover").children(shown.map(a => this.card(t, a, now))))
      .when(hidden > 0, el => el.child(h_flex().px(14).py(8).gap(6).items_center().border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
        .child(`${hidden} hidden`)
        .child(this.link(t, "usage-show-hidden", this.showHidden ? "Done" : "Show", (_e, cx) => { this.showHidden = !this.showHidden; cx.notify(); }))));
  }

  render(cx) {
    const t = theme();
    if (this.away && window()?.visible !== false) { this.away = false; this.load(cx); }
    const now = Math.floor(Date.now() / 1000);
    return v_flex().id("usage").w_full().bg(t.popover).text_color(t.foreground)
      .child(h_flex().h(36).flex_none().pl(14).pr(8).items_center().justify_between()
        .child(div().text_size(12).font_semibold().text_color(t.muted).child("Agent usage"))
        .when(Boolean(this.overlay), el => el.child(this.control(h_flex().id("usage-close").size(22).items_center().justify_center().rounded(6).text_color(t.dim))
          .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip("Close")
          .on_click(() => closeOverlay(this.overlay))
          .child(svg("mods/workspace-chrome/x.svg").size(14)))))
      .child(this.body(t, now));
  }
}
