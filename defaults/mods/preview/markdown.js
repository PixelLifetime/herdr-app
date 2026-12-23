// A message's Markdown for the preview: code fences, image names, and Markdown
// that loads nothing by itself. No host calls.

const IMAGE = /\.(?:png|jpe?g|gif|webp|svg|bmp)$/i;
const REMOTE = /^https?:\/\//i;
const QUOTE = /^(?:[ \t]{0,3}>[ \t]?)*/;
const ITEM = /^[ \t]*(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const FENCE = /^([ \t]*)((?:[-*+]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/;

const depth = (quote) => quote.split(">").length - 1;
// Columns of leading whitespace: a tab reaches the next multiple of 4.
const step = (char, at) => char === "\t" ? 4 - at % 4 : 1;
const indent = (line) => [...line.match(/^[ \t]*/)[0]].reduce((at, char) => at + step(char, at), 0);

// The line with that many columns of its indentation taken off.
function outdent(line, columns) {
  let at = 0, i = 0;
  while (at < columns && (line[i] === " " || line[i] === "\t")) at += step(line[i++], at);
  return " ".repeat(Math.max(0, at - columns)) + line.slice(i);
}

// [{type: "text", text}, {type: "code", lang, code}]. An unclosed fence runs to
// the end: it is still being written.
export function splitFences(text) {
  const parts = [];
  let plain = [], block = null, list = false;
  const flushText = () => {
    const joined = plain.join("\n").replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
    if (joined) parts.push({ type: "text", text: joined });
    plain = [];
  };
  const flushCode = () => {
    parts.push({ type: "code", lang: block.lang, code: block.lines.join("\n") });
    block = null;
  };
  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (block) {
      const quote = line.match(QUOTE)[0];
      const inside = depth(quote) >= block.depth;
      let rest = line;
      for (let i = 0; i < block.depth; i++) rest = rest.replace(/^[ \t]{0,3}>[ \t]?/, "");
      const close = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(rest);
      if (inside && close && close[1][0] === block.fence[0] && close[1].length >= block.fence.length && indent(rest) <= block.indent + 3) {
        flushCode();
        continue;
      }
      // Leaving the quote or the list item ends its code block.
      if (inside && !(block.item && rest.trim() && indent(rest) < block.indent)) {
        block.lines.push(outdent(rest, block.indent));
        continue;
      }
      flushCode();
    }
    const quote = line.match(QUOTE)[0];
    const rest = line.slice(quote.length);
    const open = FENCE.exec(rest);
    if (open && !(open[3][0] === "`" && open[4].includes("`")) && (indent(open[1]) <= 3 || list || open[2])) {
      flushText();
      const width = indent(open[1]) + (open[2]?.length ?? 0);
      block = { fence: open[3], indent: width, depth: depth(quote), item: Boolean(open[2]) || (list && width >= 2), lang: open[4].trim().split(/[\s,{]+/)[0], lines: [] };
      continue;
    }
    if (ITEM.test(rest)) list = true;
    else if (rest.trim() && !indent(rest)) list = false;
    plain.push(line);
  }
  if (block) flushCode();
  flushText();
  return parts;
}

// No image reaches TextView, so showing a message fetches nothing: images become
// links, and no "![" is left in the result, whatever Markdown makes of the line.
export function safeMarkdown(text) {
  const link = (alt, target) => {
    const url = target.trim().split(/[ \t]/)[0];
    if (/^<?data:/i.test(url)) return alt || "(embedded image)";
    return `[${alt || url.replace(/^<|>$/g, "")}](${target})`;
  };
  return text.split(/(`+[^`\n]*`+)/).map((piece, i) => i % 2 ? piece : piece
    .replace(/\[!\[([^\]\n]*)\]\([^)\n]*\)\]\(([^)\n]*)\)/g, (_m, alt, target) => link(alt, target))
    .replace(/!\[([^\]\n]*)\]\(([^)\n]*)\)/g, (_m, alt, target) => link(alt, target))
    .replace(/!\[/g, "["))
    .join("").replace(/!\[/g, "!\u200b[");
}

// A user's line breaks are meant; Markdown would join the lines.
export const keepLines = (text) => text.replace(/([^\n])\n(?=[^\n])/g, "$1  \n");

export const paragraphs = (text) => text.split(/\n[ \t]*\n/).filter((p) => p.trim());

const decode = (url) => { try { return decodeURIComponent(url); } catch { return url; } };
const isFile = (name) => IMAGE.test(name) && !/(?:^|\/)\.[a-z]+$/i.test(name);

// The image file a link target names, or null.
export function linkName(url) {
  const path = url.replace(/[?#].*$/, "");
  return isFile(path) && !/^(?!file:)[a-z][a-z0-9+.-]+:/i.test(url) ? decode(path) : null;
}

// The images a paragraph names, in order: {name} for a file (`words`: the file
// names inside a code span that isn't one itself), {url} for a remote image.
export function imageNames(paragraph) {
  const found = [], seen = new Set();
  const add = (ref) => {
    const id = ref.url ?? ref.name;
    if (!seen.has(id)) { seen.add(id); found.push(ref); }
  };
  const target = (raw, image) => {
    const url = raw.replace(/^<|>$/g, "");
    const name = linkName(url);
    if (name) add({ name });
    else if (image && REMOTE.test(url)) add({ url });
  };
  let rest = paragraph.replace(/(`+)((?:(?!\1)[^\n])+)\1/g, (_m, _ticks, code) => {
    const name = code.trim();
    if (!REMOTE.test(name)) {
      const words = /\s/.test(name) ? name.split(/[\s"']+/).filter((w) => isFile(w) && !w.includes("://")) : [];
      if (isFile(name)) add(words.length ? { name, words } : { name });
      else words.forEach((word) => add({ name: word }));
    }
    return " ";
  });
  rest = rest.replace(/(!?)\[((?:[^\[\]\n]|\[[^\]\n]*\])*)\]\([ \t]*(<[^<>\n]*>|(?:[^\s()<>]|\([^\s()<>]*\))*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)/g,
    (_m, bang, _text, url) => { target(url, Boolean(bang)); return " "; });
  rest = rest.replace(/^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(<[^<>\n]*>|\S+).*$/gm, (_m, url) => { target(url, false); return " "; });
  rest = rest.replace(/\bhttps?:\/\/\S+/gi, " ");
  for (let word of rest.split(/[\s"'`<>()\[\]{}|,;=]+/)) {
    word = word.replace(/^[*:!?]+/, "").replace(/(?::\d+)*[*:.!?…]*$/, "");
    if (word.startsWith("_") && word.endsWith("_")) word = word.slice(1, -1);
    word = word.replace(/[_.]+$/, "");
    if (isFile(word) && !word.includes("://")) add({ name: word });
  }
  return found;
}

// Where a named file can be, best first. `paths`: files the conversation's tools
// used, oldest first.
export function candidates(name, { cwd, home, paths = [] }) {
  if (/^file:\/\//i.test(name)) name = decode(name.replace(/^file:\/\/(?:localhost)?/i, ""));
  if (name.startsWith("~/")) return [home + name.slice(1)];
  if (name.startsWith("/")) return [name];
  name = name.replace(/^(?:\.\/)+/, "");
  const out = cwd ? [`${cwd.replace(/\/+$/, "")}/${name}`] : [];
  for (let i = paths.length - 1; i >= 0 && !name.startsWith(".."); i--) {
    if (paths[i].endsWith(`/${name}`) && !out.includes(paths[i])) out.push(paths[i]);
  }
  return out;
}

export const fileUrl = (path) => "file://" + path.split("/").map(encodeURIComponent).join("/");
