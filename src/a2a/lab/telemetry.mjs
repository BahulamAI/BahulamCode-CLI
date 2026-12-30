/** Opt-in lab observations only. Never record message bodies, credentials or URLs. */
import { randomUUID } from 'node:crypto';
import { appendFileSync, constants, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { historyPath } from '../../core/paths.mjs';

const sid = process.env.BAHULAM_LAB_TELEMETRY;
const instance = randomUUID();
let file;

export function observe(fields) {
  if (!file) return;
  const micros = Math.floor((performance.timeOrigin + performance.now()) * 1000);
  const at = new Date(Math.floor(micros / 1000)).toISOString()
    .replace('Z', String(micros % 1000).padStart(3, '0') + 'Z');
  appendFileSync(file, JSON.stringify({ sid, instance, at, ...fields }) + '\n', {
    mode: 0o600,
    flag: constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
  });
}

export function measureSelection(mode) {
  if (!sid) return;
  if (!/^[0-9a-f]{12}$/.test(sid)) throw new Error('Invalid lab telemetry session');
  const root = `/run/bahulam-lab/${sid}`;
  const paths = { home: homedir(), xdg: process.env.XDG_STATE_HOME, history: historyPath() };
  for (const dir of [paths.home, paths.xdg, dirname(paths.history)]) {
    if (!dir?.startsWith(root + '/') || dir.split('/').includes('..')) throw new Error('Unscoped lab path');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (realpathSync(dir) !== dir) throw new Error('Aliased lab path');
  }
  file = root + '/consumer.jsonl';
  observe({ kind: 'selection', mode, paths });
}

export function measuring() {
  return Boolean(file);
}
