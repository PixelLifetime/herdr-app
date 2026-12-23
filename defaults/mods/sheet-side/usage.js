import { closeOverlay, run, setShared, shared } from "herdr";

// The Agent usage button: opens the window, or closes the one that's open
// (the window says which; one reopened at start has a new id).
export function toggleUsage() {
  const open = shared("usage.window");
  if (!open) return run("mod.open", { name: "usage" });
  closeOverlay(open);
  setShared("usage.window", null);
}
