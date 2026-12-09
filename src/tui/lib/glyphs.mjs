export const STATUS = {
  pass: { glyph: "\u2713", label: "PASS", badge: "[PASS]", color: "brightGreen" },
  running: { glyph: "\u280b", label: "RUN", badge: "[RUN]", color: "brightCyan" },
  dep: { glyph: "\u27f3", label: "DEP", badge: "[DEP]", color: "brightYellow" },
  oom: { glyph: "\u25b2", label: "OOM", badge: "[OOM]", color: "brightMagenta" },
  fail: { glyph: "\u2717", label: "FAIL", badge: "[FAIL]", color: "brightRed" },
  wait: { glyph: "\u00b7", label: "WAIT", badge: "[WAIT]", color: "dimWhite" },
  unsupported: { glyph: "\u2298", label: "UNSP", badge: "[UNSP]", color: "yellow" },
  busy: { glyph: "\u25cf", label: "BUSY", badge: "[BUSY]", color: "brightCyan" },
  inuse: { glyph: "\u25cf", label: "INUSE", badge: "[INUSE]", color: "brightCyan" },
  destroyed: { glyph: "x", label: "GONE", badge: "[GONE]", color: "dimWhite" },
  creating: { glyph: ".", label: "MK", badge: "[MK]", color: "brightCyan" },
};

export const LOCAL_BADGE = "[LOCAL \u00b7 IN-MEM]";

export const SPINNERS = {
  unicode: ["\u280b", "\u2819", "\u2839", "\u2838", "\u283c", "\u2834", "\u2826", "\u2827", "\u2807", "\u280f"],
  ascii: ["|", "/", "-", "\\"],
  intervalMs: 100,
};

export const TREE_TOKENS = {
  expanded: "\u25be",
  collapsed: "\u25b8",
  branch: "\u251c\u2500",
  last: "\u2514\u2500",
  pipe: "\u2502",
  linkActive: "<==>",
  linkIdle: "----",
  linkDestroyed: "x==x",
  linkCreating: "....",
};

export const MEMORY_CELLS = 8;

export function memoryGauge(memoryMi, bumpedToMi) {
  const cells = MEMORY_CELLS;
  let full = 0;
  if (bumpedToMi != null && bumpedToMi > 0) {
    full = cells;
  } else if (memoryMi != null && memoryMi > 0) {
    full = Math.min(cells, Math.max(0, Math.round((memoryMi / 1024) * cells)));
  }
  const fullChars = "\u2588".repeat(full);
  const emptyChars = "\u2591".repeat(cells - full);
  const labelMi = bumpedToMi != null ? bumpedToMi : memoryMi ?? 0;
  return `${fullChars}${emptyChars} ${labelMi}Mi`;
}

export function spinnerFrame(index, ascii = false) {
  const frames = ascii ? SPINNERS.ascii : SPINNERS.unicode;
  return frames[Math.abs(index) % frames.length];
}