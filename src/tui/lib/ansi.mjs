const CODES = {
  brightGreen: "92",
  brightCyan: "96",
  brightYellow: "93",
  brightMagenta: "95",
  brightRed: "91",
  dimWhite: "2;37",
  yellow: "33",
  red: "31",
  cyanReverse: "46;30",
  magentaReverse: "45;30",
  bold: "1",
};

export function colorEnabled(env = process.env, isTTY = true) {
  if (isTTY === false) return false;
  if (env.TERM === "dumb") return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR === "1" || env.FORCE_COLOR === "true") return true;
  return true;
}

export function paint(color, text, enabled) {
  const code = CODES[color];
  if (!enabled || !code) return text;
  return `\u001b[${code}m${text}\u001b[0m`;
}

export function stripAnsi(text) {
  return String(text).replace(/\u001b\[[0-9;]*m/g, "");
}

export const ANSI_PATTERN = /\u001b\[[0-9;]*m/g;

export function paintStatus(statusEntry, enabled) {
  const glyph = statusEntry.color ? paint(statusEntry.color, statusEntry.glyph, enabled) : statusEntry.glyph;
  const badge = statusEntry.color ? paint(statusEntry.color, statusEntry.badge, enabled) : statusEntry.badge;
  return { glyph, badge, label: statusEntry.label };
}