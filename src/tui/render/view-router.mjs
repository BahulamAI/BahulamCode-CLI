import { colorEnabled } from "../lib/ansi.mjs";

export function pickMode(opts = {}) {
  const flags = opts.flags ?? {};
  const stdoutTty = opts.stdoutIsTTY === true;
  if (flags.plain || flags.noTui || !stdoutTty) return "plain";
  return "interactive";
}

export function viewForStage(store, requested) {
  if (store.discovery && (store.discovery.active || store.discovery.repos.length > 0 || store.discovery.agents.length > 0 || store.discovery.complete)) return "0";
  if (store.run) return "7";
  if (requested) return requested;
  if (store.initEvents.length > 0 && store.messages.size === 0) return "1";
  return "3";
}

export function colorsFor(opts = {}) {
  return colorEnabled(opts.env ?? process.env, opts.streamIsTTY ?? true);
}

export function localBadgeChrome() {
  return "[LOCAL · IN-MEM]";
}