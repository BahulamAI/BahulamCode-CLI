/**
 * Deterministic validator for the pinned emission-contract v1.0 schema.
 *
 *  - pure function of its input (no timers, no random, no env reads);
 *  - `validation_errors` are accumulated in schema field order, then sorted
 *    by (line index, field path) for a stable output on identical input;
 *  - `schema_valid:true` requires an EMPTY `validation_errors[]`.
 *
 * Only node builtins. JSON-native check (no external JSON-schema library)
 * keeps single-line transcripts validatable at replay time.
 */

import { SCHEMA } from './schema.mjs';
import { RECORD_KINDS, B_ROW_KINDS, CHUNK_KIND, EVENT_KINDS } from '../events/records.mjs';

function error(index, type, field, rule) {
  return { index, type, field, rule };
}

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value);
}

function checkValue(value, spec, index, field, errors) {
  const type = spec.type;
  if (type === 'enum') {
    if (typeof value !== 'string' || !spec.values.includes(value)) {
      errors.push(error(index, 'value', field, `enum:${spec.values.join('|')}`));
    }
    return;
  }
  if (type === 'constant') {
    if (value !== spec.value) {
      errors.push(error(index, 'value', field, `constant:${spec.value}`));
    }
    return;
  }
  if (Array.isArray(type)) {
    const okTypes = type;
    const matched = okTypes.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'string') return typeof value === 'string';
      if (t === 'integer') return Number.isInteger(value);
      if (t === 'boolean') return typeof value === 'boolean';
      return false;
    });
    if (!matched) errors.push(error(index, 'type', field, `oneOf:${okTypes.join('|')}`));
    return;
  }
  switch (type) {
    case 'string':
      if (typeof value !== 'string') errors.push(error(index, 'type', field, 'string'));
      else if (spec.pattern && !new RegExp(spec.pattern).test(value)) errors.push(error(index, 'value', field, `pattern:${spec.pattern}`));
      else if (spec.maxBytes && Buffer.byteLength(value, 'utf8') > spec.maxBytes) errors.push(error(index, 'value', field, `maxBytes:${spec.maxBytes}`));
      break;
    case 'integer':
      if (!Number.isInteger(value)) errors.push(error(index, 'type', field, 'integer'));
      break;
    case 'boolean':
      if (typeof value !== 'boolean') errors.push(error(index, 'type', field, 'boolean'));
      break;
    case 'array':
      if (!Array.isArray(value)) errors.push(error(index, 'type', field, 'array'));
      else if (spec.items) {
        value.forEach((item, itemIndex) => {
          if (spec.items.fields) checkFields(item, spec.items.fields, index, `${field}[${itemIndex}]`, errors);
          else checkValue(item, spec.items, index, `${field}[${itemIndex}]`, errors);
        });
      }
      break;
    case 'object':
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        errors.push(error(index, 'type', field, 'object'));
      } else if (spec.fields) checkFields(value, spec.fields, index, field, errors);
      break;
    default:
      break;
  }
}

function checkFields(record, fieldSpecs, index, prefix, errors) {
  for (const [field, spec] of Object.entries(fieldSpecs)) {
    const fullField = prefix ? `${prefix}.${field}` : field;
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      if (spec.required) errors.push(error(index, 'missing', fullField, 'required'));
      continue;
    }
    if (!(field in record) || record[field] === undefined) {
      if (spec.required) errors.push(error(index, 'missing', fullField, 'required'));
      continue;
    }
    const value = record[field];
    if (value === null) {
      if (spec.type === 'null' || (Array.isArray(spec.type) && spec.type.includes('null'))) continue;
      if (spec.required) errors.push(error(index, 'type', fullField, 'non-null'));
      continue;
    }
    if (spec.format === 'date-time') {
      if (!isIsoTimestamp(value)) errors.push(error(index, 'value', fullField, 'date-time'));
      continue;
    }
    if (spec.type === 'object' || spec.type === 'array' || Array.isArray(spec.type)) {
      checkValue(value, spec, index, fullField, errors);
      continue;
    }
    checkValue(value, spec, index, fullField, errors);
  }
}

function shapeFor(kind) {
  if (SCHEMA.records[kind]) return { kind, shape: SCHEMA.records[kind] };
  if (SCHEMA.events[kind]) return { kind, shape: SCHEMA.events[kind] };
  return null;
}

/**
 * Validate one transcript line object.
 * @returns {{kind: string|null, errors: Array<object>}}
 */
export function validateLine(line, index = 0) {
  const errors = [];
  if (line === null || typeof line !== 'object' || Array.isArray(line)) {
    return { kind: null, errors: [error(index, 'type', 'line', 'object')] };
  }
  if (!isIsoTimestamp(line.ts)) {
    errors.push(error(index, 'missing', 'ts', 'date-time'));
  }
  if (typeof line.kind !== 'string' || line.kind.length === 0) {
    const shapeKind = shapeFromFields(line);
    if (shapeKind === null) {
      errors.push(error(index, 'missing', 'kind', 'string'));
      return { kind: null, errors };
    }
    return { kind: shapeKind, errors: checkShape(line, shapeKind, index, errors) };
  }
  const kind = line.kind;
  const resolved =
    shapeFor(kind) ||
    ((kind === B_ROW_KINDS[0] || kind === B_ROW_KINDS[1]) && shapeFor(RECORD_KINDS.B_REGISTRY_ROW)) ||
    (kind === CHUNK_KIND && shapeFor(EVENT_KINDS.TOOL_CALL_OUTPUT_CHUNK)) ||
    null;
  if (!resolved) {
    errors.push(error(index, 'value', 'kind', `unknown:${kind}`));
    return { kind, errors };
  }
  return { kind, errors: checkShape(line, resolved.kind, index, errors) };
}

function shapeFromFields(line) {
  if (typeof line.call_id === 'string' && typeof line.command === 'string' && typeof line.timeout_ms === 'number') {
    return EVENT_KINDS.TOOL_CALL_STARTED;
  }
  if (typeof line.call_id === 'string' && typeof line.chunk === 'string') {
    return EVENT_KINDS.DEP_INSTALL_OUTPUT_CHUNK;
  }
  return null;
}

function checkShape(line, resolvedKind, index, errors) {
  const { shape } = shapeFor(resolvedKind) || {};
  if (shape && shape.fields) {
    checkFields(line, shape.fields, index, '', errors);
  }
  return errors;
}

/**
 * Validate a whole transcript (already parsed JSONL).
 * @returns {{event_count: number, validation_errors: Array<object>}}
 */
export function validateTranscriptLines(lines) {
  const all = [];
  lines.forEach((line, index) => {
    const { errors } = validateLine(line, index);
    all.push(...errors);
  });
  all.sort((a, b) => (a.index - b.index) || String(a.field).localeCompare(String(b.field)) || String(a.rule).localeCompare(String(b.rule)));
  return { event_count: lines.length, validation_errors: all };
}

/**
 * Validate an emission-contract.json document (the J record).
 * @returns {{schema_valid: boolean, validation_errors: Array<object>}}
 */
export function validateContractDoc(doc) {
  const errors = [];
  const index = 0;
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
    return { schema_valid: false, validation_errors: [error(0, 'type', 'contract', 'object')] };
  }
  if (doc.kind !== RECORD_KINDS.J_CONTRACT) errors.push(error(index, 'value', 'kind', `constant:${RECORD_KINDS.J_CONTRACT}`));
  if (typeof doc.run_id !== 'string') errors.push(error(index, 'type', 'run_id', 'string'));
  if (!isIsoTimestamp(doc.ts)) errors.push(error(index, 'missing', 'ts', 'date-time'));
  for (const [field, spec] of Object.entries(SCHEMA.records[RECORD_KINDS.J_CONTRACT].fields)) {
    if (!(field in doc)) {
      errors.push(error(index, 'missing', field, 'required'));
      continue;
    }
    checkValue(doc[field], spec, index, field, errors);
  }
  errors.sort((a, b) => String(a.field).localeCompare(String(b.field)) || String(a.rule).localeCompare(String(b.rule)));
  return { schema_valid: errors.length === 0, validation_errors: errors };
}

/**
 * Parse transcript JSONL text into line objects WITHOUT touching the FS.
 * Malformed lines yield {parse_error: true} placeholders so callers can
 * report them deterministically.
 */
export function parseTranscriptText(text) {
  const lines = [];
  const raw = text.split('\n');
  for (const chunk of raw) {
    if (chunk.trim() === '') continue;
    try {
      lines.push(JSON.parse(chunk));
    } catch {
      lines.push({ parse_error: true, raw: chunk.slice(0, 200) });
    }
  }
  return lines;
}

export { error as validationError };