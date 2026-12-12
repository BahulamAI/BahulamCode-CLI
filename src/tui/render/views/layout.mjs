import { colorEnabled, paint, stripAnsi } from "../../lib/ansi.mjs";
import { LOCAL_BADGE } from "../../lib/glyphs.mjs";
import { renderFollowBadge } from "../../lib/follow.mjs";
import { viewName } from '../../lib/view-labels.mjs';

export function colClip(text, cols, fill = " ") {
  const lines = String(text).split("\n");
  const out = [];
  for (const line of lines) {
    const stripped = stripAnsi(line);
    let visible = 0;
    let result = "";
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === "\u001b") {
        let j = i;
        while (j < line.length && line[j] !== "m") j += 1;
        const seq = line.slice(i, j + 1);
        result += seq;
        i = j;
        continue;
      }
      if (visible < cols) {
        result += ch;
        visible += 1;
      }
    }
    if (visible < cols) result += fill.repeat(cols - visible);
    out.push(result);
  }
  return out;
}

export function constrain(lines, opts) {
  const cols = opts.cols ?? 80;
  const rows = opts.rows ?? 24;
  let out = [];
  for (const line of lines) out.push(...colClip(line, cols));
  const keepHead = opts.keepHead;
  const keepTail = opts.keepTail;
  if (out.length <= rows) return out;
  if (typeof keepTail === "number" && keepTail > 0) {
    const tail = out.slice(out.length - keepTail);
    const headCap = Math.max(0, rows - keepTail - 1);
    const head = out.slice(0, headCap);
    return [...head, "\u2026", ...tail];
  }
  return out.slice(0, rows);
}

export function chromeLine(opts) {
  const cols = opts.cols ?? 80;
  const viewId = opts.viewId ?? "?";
  const follow = opts.followMode ? ` ${renderFollowBadge({ mode: opts.followMode })}` : "";
  const right = `${follow} ${LOCAL_BADGE} [0-8 switch] [j/k navigate]`;
  const failure = String(opts.viewTitle ?? '').includes('fail-fast') ? ' · Failed' : '';
  const left = ` bahulam-tui :: ${viewName(viewId)}${failure}`;
  const pad = Math.max(1, cols - left.length - right.length);
  return colClip(left + " ".repeat(pad) + right, cols).join("");
}

export function envAnsi(opts) {
  return colorEnabled(opts.env ?? process.env, opts.isTTY ?? true) && opts.plainMode !== true;
}
