// Drafts, and the message Send pastes into a lead's terminal. No host calls.
import { stateOf } from "./needs.js";

// The person's unsent answer, without options the item no longer has. `stale`:
// the agent changed the item since.
export function draftOf({ item, reply }) {
  const draft = reply.draft ?? {};
  const picked = item.options.map((o) => o.label).filter((label) => draft.picked?.includes(label));
  return {
    picked: item.multi ? picked : picked.slice(0, 1),
    text: typeof draft.text === "string" ? draft.text : "",
    stale: draft.rev !== undefined && draft.rev !== item.rev,
  };
}

export const answered = (draft) => draft.picked.length > 0 || draft.text.trim() !== "";

export function ready(entry) {
  const draft = draftOf(entry);
  return stateOf(entry) === "open" && !draft.stale && answered(draft);
}

// Without control characters: they would end the paste, or press keys.
const plain = (text) => text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").trim();
const indented = (text) => plain(text).replace(/\n/g, "\n  ");

// `list`: [{ item, picked, text }] of one terminal.
export function message(list) {
  const lines = [`My answers from the "Needs you" panel (${list.length}):`];
  for (const { item, picked, text } of list) {
    lines.push("", `${item.id}: ${indented(item.title)}`);
    if (picked.length) lines.push(`  Answer: ${picked.map(indented).join("; ")}`);
    if (plain(text)) lines.push(`  ${picked.length ? "Note" : "Answer"}: ${indented(text)}`);
  }
  lines.push("", `Close each item once you've acted on it: herdr-app needs done <id> (${list.map(({ item }) => item.id).join(", ")}).`);
  return lines.join("\n");
}

// Why `hc send --json` failed, in one sentence.
export function sendProblem(result, who) {
  let error;
  try { error = JSON.parse(result.stdout.trim() || result.stderr).error; } catch {}
  if (error?.kind === "blocked") return `Not sent: ${who} is waiting at a permission question, so answer that in its terminal and send again.`;
  if (error?.kind === "not_found" || error?.kind === "finished") return `Not sent: ${who}'s terminal is gone.`;
  const why = (error?.message || result.stderr.trim() || "hc failed").split("\n")[0].replace(/\.$/, "");
  return `Not sent to ${who}: ${why}.`;
}

export const isImage = (path) => /\.(?:png|jpe?g|gif|webp|svg|bmp)$/i.test(path);
export const isAbsolute = (path) => /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path);
export const fileName = (path) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function fileUrl(path) {
  const parts = path.replace(/\\/g, "/").split("/").map((part, i) => i === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part));
  return "file://" + (parts[0] ? "/" : "") + parts.join("/");
}

export function ago(ms, now = Date.now()) {
  const s = Math.max(0, now - ms) / 1000;
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)} min` : s < 86400 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86400)} d`;
}
