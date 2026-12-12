/**
 * Shipped npm-side model defaults.
 *
 * Source of truth is backend `app/services/model_defaults.py`; release sync
 * writes `model-defaults-default.json` next to the shipped catalog.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const FALLBACK_MODEL_DEFAULTS = Object.freeze({
  reasoning: 'deepseek/deepseek-v4.1-flash-1017',
  fast: 'deepseek/deepseek-v4.1-flash-1017',
  planning: 'deepseek/deepseek-v4-pro',
});

const _dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULTS_PATH = path.join(_dirname, 'model-defaults-default.json');

function clean(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function readShippedModelDefaults() {
  try {
    const data = JSON.parse(fs.readFileSync(DEFAULTS_PATH, 'utf-8'));
    const defaults = data?.defaults && typeof data.defaults === 'object' ? data.defaults : {};
    return {
      reasoning: clean(defaults.reasoning) || FALLBACK_MODEL_DEFAULTS.reasoning,
      fast: clean(defaults.fast) || FALLBACK_MODEL_DEFAULTS.fast,
      planning: clean(defaults.planning) || FALLBACK_MODEL_DEFAULTS.planning,
    };
  } catch {
    return { ...FALLBACK_MODEL_DEFAULTS };
  }
}

export const SHIPPED_MODEL_DEFAULTS = readShippedModelDefaults();
export const DEFAULT_REASONING_MODEL = SHIPPED_MODEL_DEFAULTS.reasoning;
export const DEFAULT_FAST_MODEL = SHIPPED_MODEL_DEFAULTS.fast;
export const DEFAULT_PLANNING_MODEL = SHIPPED_MODEL_DEFAULTS.planning;

function envModel(names, fallback) {
  for (const name of names) {
    const value = typeof process !== 'undefined' ? process.env?.[name] : null;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return fallback;
}

// Keep the named /model modes aligned with the backend chat mode matrix.
export const CHAT_MODE_DEFAULTS = Object.freeze({
  fast: envModel(['BAHULAM_CHAT_FAST_MODEL'], DEFAULT_FAST_MODEL),
  thinking: envModel(['BAHULAM_CHAT_THINKING_MODEL'], DEFAULT_PLANNING_MODEL),
  extra_thinking: envModel(['BAHULAM_CHAT_EXTRA_THINKING_MODEL'], 'minimax/minimax-m3'),
  max_thinking: envModel(['BAHULAM_CHAT_MAX_THINKING_MODEL'], 'deepseek/deepseek-v4-pro'),
});
