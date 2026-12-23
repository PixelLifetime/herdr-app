// How an agent's text is shown, in one place.
import { TextView } from "gpui-base";

// Nothing may load by itself: HTML stays text and an image becomes a link (a
// zero-width space keeps the "!" from starting one). `vec![…]` and `#![…]` in
// code are left alone.
const REMOTE_IMAGE = /!(?=\[[^\[\]\n]*\]\([ \t]*<?https?:)/gi;
const IMAGE = /!(?=\[(?:[^\[\]\n]|\[[^\[\]\n]*\])*\][(\[])|(?<![\w#])!(?=\[)/g;

export function formatted(id, markdown) {
  return TextView.markdown(id, markdown.replace(REMOTE_IMAGE, "").replace(IMAGE, "!\u200b")).raw_html(false).selectable(true);
}
