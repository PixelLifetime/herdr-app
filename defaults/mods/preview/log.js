// Claude Code's conversation log (JSON lines, often tens of megabytes): reads its
// end, then only what was appended, and turns records into messages.
// `read(from, length)` does the reading, so nothing here calls the host.

const CHUNK = 4 * 1024 * 1024; // the longest line read is half as long again
const SLICE = 400 * 1024; // parsed between two pauses
const RECORD = /"type":\s*"(?:user|assistant|queued_command)"/;

// Run as `sh -c READ sh <path> <from> <length>`; a negative `from` means the last
// `length` bytes. Prints "<inode> <size> <from>", then the bytes.
export const READ = `[ -f "$1" ] || exit 3
i=$(ls -di -- "$1" | awk '{print $1}'); s=$(($(wc -c < "$1"))); f=$2
[ "$f" -ge 0 ] || f=$((s - $3)); [ "$f" -ge 0 ] || f=0
n=$((s - f)); [ "$n" -le "$3" ] || n=$3; [ "$n" -ge 0 ] || n=0
echo "$i $s $f"
tail -c +$((f + 1)) -- "$1" | head -c "$n"`;

export function parseRead(stdout) {
  const end = stdout.indexOf("\n");
  const [inode, size, from] = stdout.slice(0, end).split(" ");
  return { inode, size: Number(size), from: Number(from), data: stdout.slice(end + 1) };
}

// The bytes `text` was decoded from. A read starting mid-file can split a
// character: each of its stray bytes decodes as one U+FFFD.
export function utf8Length(text) {
  let stray = 0;
  while (text[stray] === "\ufffd") stray++;
  let bytes = text.length;
  const wide = /[^\x00-\x7f]+/g;
  wide.lastIndex = stray;
  for (let match; (match = wide.exec(text)); ) {
    for (let i = 0; i < match[0].length; i++) {
      const c = match[0].charCodeAt(i);
      bytes += c >= 0x800 && (c < 0xd800 || c >= 0xe000) ? 2 : 1;
    }
  }
  return bytes;
}

const GROUPS = {
  Bash: "run", Read: "read", NotebookRead: "read", Edit: "edit", MultiEdit: "edit", Write: "edit",
  NotebookEdit: "edit", Grep: "search", Glob: "search", Agent: "agent", Task: "agent", Workflow: "agent",
  WebFetch: "web", WebSearch: "web",
};
const PHRASES = [
  ["run", "ran 1 command", "ran # commands"],
  ["read", "read 1 file", "read # files"],
  ["edit", "edited 1 file", "edited # files"],
  ["search", "searched the code", "searched the code"],
  ["agent", "started 1 agent", "started # agents"],
  ["web", "made 1 web request", "made # web requests"],
  ["other", "used 1 tool", "used # tools"],
];

export function toolSummary(uses) {
  const text = PHRASES.map(([group, one, many]) => {
    const of = uses.filter((use) => use.group === group);
    // The same file read twice is one file.
    const count = group === "read" || group === "edit" ? new Set(of.map((use, i) => use.path ?? i)).size : of.length;
    return count && (count === 1 ? one : many.replace("#", count));
  }).filter(Boolean).join(", ");
  return text && text[0].toUpperCase() + text.slice(1);
}

const tag = (text, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim() ?? "";

const textOf = (content) => typeof content === "string" ? content
  : Array.isArray(content) ? content.filter((block) => block?.type === "text").map((block) => block.text).join("\n\n") : "";

// What a person's record shows: their words, a slash command, or a quiet note.
function userItem(raw) {
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<\/?pasted_content\b[^>]*>/g, "").trim();
  if (!text) return null;
  if (/^<command-(?:name|message|args)>/.test(text)) {
    const name = tag(text, "command-name").replace(/^\//, ""), args = tag(text, "command-args");
    return name ? { kind: "user", text: `/${name}${args ? ` ${args}` : ""}` } : null;
  }
  if (/^<bash-input>/.test(text)) return { kind: "user", text: `! ${tag(text, "bash-input")}` };
  if (/^\[Request interrupted/.test(text)) return { kind: "note", text: "Interrupted" };
  if (/^<hc>/.test(text)) return tag(text, "hc") ? { kind: "note", text: tag(text, "hc") } : null;
  // Output and messages that Claude Code or a program put there.
  if (/^<(?:local-command-[\w-]+|bash-stdout|bash-stderr|task-notification|artifact-content-authored-by-others|channel|user-memory-input)\b/.test(text)) return null;
  return { kind: "user", text };
}

// Adds what one record shows. True when something was added.
function addRecord(record, items, paths) {
  const { type } = record;
  const hidden = record.isSidechain || record.isMeta || record.isCompactSummary || record.isVisibleInTranscriptOnly;
  const origin = record.origin?.kind ?? record.attachment?.origin?.kind;
  if (hidden) return false;
  if (type === "user" || type === "attachment") {
    // A message typed while Claude works is kept as a queued command.
    const queued = record.attachment;
    if (type === "attachment" && (queued?.type !== "queued_command" || queued.commandMode !== "prompt" || queued.isMeta)) return false;
    if (origin && origin !== "human") return false;
    const item = userItem(textOf(type === "user" ? record.message?.content : queued.prompt));
    if (item) items.push({ ...item, id: `${record.uuid}`, cwd: record.cwd });
    return Boolean(item);
  }
  if (type !== "assistant") return false;
  const content = record.message?.content;
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
  let added = false;
  blocks.forEach((block, i) => {
    if (block?.type === "text" && block.text?.trim() && block.text !== "No response requested.") {
      items.push({ kind: "assistant", id: `${record.uuid}.${i}`, text: block.text, cwd: record.cwd });
    } else if (block?.type === "tool_use") {
      const input = block.input ?? {};
      const path = [input.file_path, input.notebook_path, input.path, input.filename].find((p) => typeof p === "string" && p.startsWith("/"));
      if (path) { paths.delete(path); paths.add(path); }
      let last = items[items.length - 1];
      if (last?.kind !== "tools") items.push((last = { kind: "tools", id: `${record.uuid}.t${i}`, uses: [] }));
      last.uses.push({ group: GROUPS[block.name] ?? "other", path });
    } else return;
    added = true;
  });
  return added;
}

export class Log {
  constructor(read, chunk = CHUNK) {
    this.read = read;
    this.chunk = chunk; // bytes read at once
    this.longest = chunk * 1.5; // exec returns at most 8 MiB
    this.pause = async () => {};
    this.clear();
  }

  clear() {
    this.items = []; // oldest first
    this.paths = new Set(); // files the tools used, latest last
    this.inode = null;
    this.start = 0; // the first byte that was read
    this.end = 0; // after the last complete line that was read
    this.ragged = false; // `end` is inside a line that was given up on
    this.lines = 0;
    this.records = 0; // lines of a type this reader knows
  }

  // Lines were there, and none of them was one of Claude Code's messages.
  get unknown() { return this.lines > 0 && !this.records && !this.start; }

  async load() {
    this.clear();
    let tail, first, cut;
    for (let length = this.chunk; ; length = this.longest) {
      tail = await this.read(-1, length);
      first = tail.from ? tail.data.indexOf("\n") + 1 : 0; // drop the partial first line
      cut = tail.data.lastIndexOf("\n") + 1;
      if (!tail.from || (first && cut > first) || length >= this.longest) break;
    }
    this.inode = tail.inode;
    if (tail.from && !first) {
      this.start = tail.from;
      this.end = tail.size;
      this.ragged = true;
    } else {
      this.start = tail.from + utf8Length(tail.data.slice(0, first));
      const body = tail.data.slice(first, Math.max(first, cut));
      this.end = this.start + utf8Length(body);
      await this.add(body);
    }
    for (let i = 0; i < 6 && this.items.length < 20 && this.start; i++) await this.earlier();
    return true;
  }

  // Reads what is new. True when the messages changed.
  async refresh() {
    if (this.inode === null) return this.load();
    let changed = false;
    for (let length = this.chunk; ; ) {
      // One byte early: it must still end a line, or the file was rewritten.
      const back = this.end && !this.ragged ? 1 : 0;
      const next = await this.read(this.end - back, length + back);
      if (next.inode !== this.inode || next.size < this.end || next.size - this.end > 4 * this.chunk || (back && next.data[0] !== "\n")) {
        await this.load();
        return true;
      }
      const data = next.data.slice(back);
      const cut = data.lastIndexOf("\n") + 1;
      const more = next.size - this.end > length;
      if (!cut) {
        if (!more) return changed; // the last line is still being written
        if (length < this.longest) length = this.longest;
        else {
          this.end += length;
          this.ragged = true;
        }
        continue;
      }
      const text = data.slice(0, cut);
      changed = (await this.add(text)) || changed;
      this.end += utf8Length(text);
      this.ragged = false;
      if (!more) return changed;
    }
  }

  // Reads the part before what was read. False when there is none.
  async earlier() {
    if (!this.start) return false;
    for (let length = this.chunk; ; length = this.longest) {
      const from = Math.max(0, this.start - length);
      const part = await this.read(from, this.start - from);
      if (part.inode !== this.inode || part.size < this.start) return false;
      const first = from ? part.data.indexOf("\n") + 1 : 0;
      // Only the end of a longer line: read more, or give up on it.
      if (from && (!first || first >= part.data.length)) {
        if (length < this.longest) continue;
        this.start = from;
        return true;
      }
      const start = from + utf8Length(part.data.slice(0, first));
      await this.add(part.data.slice(first), true);
      this.start = start;
      return true;
    }
  }

  async add(text, older = false) {
    const items = older ? [] : this.items;
    const paths = older ? new Set() : this.paths;
    let changed = false, parsed = 0;
    for (let from = 0; from < text.length; ) {
      let to = text.indexOf("\n", from);
      if (to < 0) to = text.length;
      const line = text.slice(from, to);
      from = to + 1;
      if (!line) continue;
      this.lines++;
      if (!RECORD.test(line)) continue;
      // Tool results show nothing and are most of the bytes.
      if (line.includes('"tool_use_id"') && line.includes('"type":"user"')) { this.records++; continue; }
      let record;
      try { record = JSON.parse(line.replace(/^\0+/, "")); } catch { continue; }
      if (record?.type === "user" || record?.type === "assistant" || record?.attachment?.type === "queued_command") this.records++;
      else continue;
      changed = addRecord(record, items, paths) || changed;
      if ((parsed += line.length) > SLICE) {
        parsed = 0;
        await this.pause();
      }
    }
    if (older) {
      const last = items[items.length - 1];
      if (last?.kind === "tools" && this.items[0]?.kind === "tools") this.items[0].uses.unshift(...items.pop().uses);
      this.items = items.concat(this.items);
      this.paths = new Set([...[...paths].filter((path) => !this.paths.has(path)), ...this.paths]);
    }
    return changed;
  }
}
