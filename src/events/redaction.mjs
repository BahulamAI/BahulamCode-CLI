/**
 * Credential redaction filter (AC-B5) — zero-credentials guarantee for the
 * emission surface.
 *
 * Every record, event and chunk payload emitted by the cli emission core
 * passes through this filter BEFORE it reaches any sink (bus subscriber,
 * transcript.jsonl, emission-contract.json, stdout/stderr rendering).
 *
 * Guarantees:
 *  - peer token VALUE (X-Bahulam-Workbench-Peer / ~/.bahulam/factory/peer.token)
 *  - x-bahulam-local-token VALUE
 *  - gateway credentials (token values, bearer auth, user:pass in URLs,
 *    credential query params)
 * NEVER appear in any emitted artifact, at rest or in renderings.
 *
 * Only node builtins. No external dependencies.
 */

const DEFAULT_PATTERNS = [
  {
    name: 'authorization-bearer',
    re: /(authorization\s*[:=]\s*bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replace: '$1<redacted>',
  },
  {
    name: 'x-bahulam-local-token',
    re: /(x-bahulam-local-token\s*[:=]\s*)[A-Za-z0-9._~+/=-]+/gi,
    replace: '$1<redacted>',
  },
  {
    name: 'peer-token',
    re: /(peer[_ -]?token\s*[:=]\s*)(["']?)([^\s,;"']+)(["']?)/gi,
    replace: '$1$2<redacted>$4',
  },
  {
    name: 'token-header-flag',
    re: /(-H\s+['"]x-bahulam-local-token:\s*)[^'"]*/gi,
    replace: '$1<redacted>',
  },
  {
    name: 'url-password',
    re: /(\/\/[^/@\s:]+:)[^/@\s]+(@)/g,
    replace: '$1<redacted>$2',
  },
  {
    name: 'query-credential',
    re: /([?&](?:api[_-]?key|token|access_token|client_secret|auth|authorization|key)=)[^&#\s]+/gi,
    replace: '$1<redacted>',
  },
  {
    name: 'generic-api-key',
    re: /\b(sk-[A-Za-z0-9_-]{20,})\b/g,
    replace: '<redacted>',
  },
];

export const REDACTION_MARKER = '<redacted>';

/**
 * A Redactor instance holds registered secret VALUES (e.g. the peer token
 * value once issued) plus the always-on heuristic patterns above.
 */
export class Redactor {
  #exactValues = new Map();

  /**
   * @param {{values?: Array<{value: string, label: string}>}} [options]
   */
  constructor(options = {}) {
    for (const entry of options.values || []) {
      this.registerValue(entry.value, entry.label);
    }
  }

  registerValue(value, label = 'secret') {
    if (typeof value === 'string' && value.length > 0) {
      this.#exactValues.set(value, String(label));
    }
    return this;
  }

  hasRegistered(value) {
    return this.#exactValues.has(value);
  }

  get registeredCount() {
    return this.#exactValues.size;
  }

  text(input) {
    if (typeof input !== 'string') return typeof input === 'number' || typeof input === 'boolean' ? String(input) : '';
    let out = input;
    for (const [value, label] of this.#exactValues) {
      out = out.split(value).join(`<redacted:${label}>`);
    }
    for (const pattern of DEFAULT_PATTERNS) {
      out = out.replace(pattern.re, pattern.replace);
    }
    return out;
  }

  deep(value) {
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) {
      const result = [];
      for (const item of value) result.push(this.deep(item));
      return result;
    }
    if (value && typeof value === 'object') {
      const result = {};
      for (const [key, item] of Object.entries(value)) {
        result[this.text(key)] = this.deep(item);
      }
      return result;
    }
    return value;
  }
}

export const defaultRedactor = new Redactor();