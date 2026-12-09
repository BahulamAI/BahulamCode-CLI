export function isoUtc(ts) {
  if (ts == null) return new Date().toISOString();
  const d = ts instanceof Date ? ts : new Date(ts);
  const t = Number.isNaN(d.getTime()) ? new Date() : d;
  return t.toISOString();
}

export function clockInteractive(ts, opts = {}) {
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return "--:--:--";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const core = `${hh}:${mm}:${ss}`;
  if (opts.ms) return `${core}.${String(d.getMilliseconds()).padStart(3, "0")}`;
  return core;
}

export function clockRelative(ts, startTs, opts = {}) {
  const a = new Date(startTs).getTime();
  const b = new Date(ts).getTime();
  const delta = Number.isNaN(a) || Number.isNaN(b) ? 0 : Math.max(0, b - a);
  const mins = Math.floor(delta / 60000);
  const secs = Math.floor((delta % 60000) / 1000);
  const tenths = Math.floor((delta % 1000) / 100);
  return `${opts.ms ? `+${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${tenths}` : `+${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`}`;
}

export function duration(ms) {
  if (ms == null) return "0ms";
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "0ms";
  if (v < 1000) return `${Math.round(v)}ms`;
  if (v < 60000) return `${(v / 1000).toFixed(1)}s`;
  const mins = Math.floor(v / 60000);
  const secs = Math.round((v % 60000) / 1000);
  return `${mins}m ${secs}s`;
}

export function midTrunc(text, max) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  const keep = Math.max(3, max - 1);
  const head = Math.ceil(keep * 0.55);
  const tail = keep - head;
  return `${s.slice(0, head)}\u2026${s.slice(s.length - tail)}`;
}

export function leftTruncPath(path, max) {
  const s = String(path ?? "");
  if (s.length <= max) return s;
  const name = s.split("/").pop() ?? s;
  if (name.length >= max) return name.slice(0, max);
  const head = max - name.length - 1;
  return `\u2026${s.slice(s.length - head)}/${name}`.slice(0, max + 1);
}

export function cap(text, max) {
  const s = String(text ?? "");
  const escaped = s.replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  if (escaped.length <= max) return escaped;
  return `${escaped.slice(0, max - 3)}\u2026`;
}

export function quoteLogfmt(value) {
  const s = String(value ?? "");
  const escaped = s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
  return `"${escaped}"`;
}