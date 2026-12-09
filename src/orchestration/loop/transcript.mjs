import * as fs from 'node:fs';
import { RECORD_KINDS, KIND_LESS_EVENTS, LOOP_EMITTED_KINDS } from './lifecycle.mjs';
import { F_STATUS_VALUES } from './typed-status.mjs';
import { OOM_PHASES } from './recovery.mjs';

export function parseTranscriptLines(text) {
  const events = [];
  let index = 0;
  for (const line of String(text ?? '').split('\n')) {
    index += 1;
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`transcript line ${index} is not valid NDJSON: ${error.message}`);
    }
    const shape = validateEventShape(event);
    if (!shape.ok) {
      throw new Error(`transcript line ${index} failed event shape validation: ${shape.errors.join('; ')}`);
    }
    events.push(event);
  }
  return events;
}

export function readTranscriptFile(transcriptPath) {
  const raw = fs.readFileSync(transcriptPath, 'utf-8');
  return parseTranscriptLines(raw);
}

export function appendTranscriptLine(stream, event) {
  const shape = validateEventShape(event);
  if (!shape.ok) {
    throw new Error(`Refusing to record malformed event: ${shape.errors.join('; ')}`);
  }
  stream.write(`${JSON.stringify(event)}\n`);
}

export function discriminateEvent(event) {
  if (event.kind) return event.kind === 'output_chunk' ? 'tool-call.output_chunk' : event.kind;
  if (typeof event.call_id === 'string') {
    if (event.parent_message_id !== undefined && event.agent_slug !== undefined
        && event.command !== undefined && event.timeout_ms !== undefined) {
      return 'tool-call.started';
    }
    if (event.chunk !== undefined && event.agent_slug === undefined && event.command === undefined) {
      return 'dep.install_output_chunk';
    }
  }
  return null;
}

function isDateIso(value) {
  if (typeof value !== 'string' || !value.length) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime());
}

export function validateEventShape(event) {
  const errors = [];
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    return { ok: false, errors: ['event must be an object'] };
  }
  const kind = event.kind ?? discriminateEvent(event);
  const discriminated = discriminateEvent(event);
  if (event.kind !== undefined && typeof event.kind !== 'string') {
    errors.push('kind must be a string when present');
  }
  if (event.kind !== undefined && !event.kind.length) errors.push('kind must be non-empty');
  if (event.kind === undefined && discriminated === null) {
    errors.push(`cannot discriminate event shape into tool-call.started | dep.install_output_chunk`);
  } else if (typeof kind === 'string' && !KIND_LESS_EVENTS.includes(kind) && !RECORD_KINDS.includes(kind)) {
    errors.push(`unknown kind ${kind}`);
  }
  if (typeof event.ts !== 'string' || !isDateIso(event.ts)) errors.push('ts must be an ISO-8601 string');
  if (kind === 'USER') {
    if (typeof event.run_id !== 'string' || !event.run_id.length) errors.push('USER.run_id required');
    if (typeof event.text !== 'string') errors.push('USER.text required');
    if (!['prompt', 'arg', 'stdin'].includes(event.source)) errors.push('USER.source must be prompt|arg|stdin');
  }
  if (kind === 'F_result') {
    if (!F_STATUS_VALUES.includes(event.status)) errors.push(`F_result.status must be one of ${F_STATUS_VALUES.join(',')}`);
    if (!isDateIso(event.started_at)) errors.push('F_result.started_at must be an ISO-8601 string');
  }
  if (kind === 'H_oom') {
    if (!OOM_PHASES.includes(event.phase)) errors.push(`H_oom.phase must be one of ${OOM_PHASES.join(',')}`);
    if (event.bump_to_memory_mib !== 1024) errors.push('H_oom.bump_to_memory_mib must be 1024');
  }
  if (kind === 'I_run' && typeof event.run_id !== 'string') errors.push('I_run.run_id required');
  if (kind === 'output_chunk') {
    if (!['stdout', 'stderr'].includes(event.channel)) errors.push('output_chunk.channel must be stdout|stderr');
    if (event.flush !== 'line') errors.push('output_chunk.flush must be "line"');
    if (typeof event.payload !== 'string') errors.push('output_chunk.payload must be a string');
  }
  return { ok: errors.length === 0, errors, kind };
}

export function sequenceKey(event) {
  const callKey = event.call_id ?? '';
  const runKey = event.run_id ?? '';
  return `${event.kind}#${callKey}#${runKey}`;
}

export function sameEventSequence(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

export function computeKRecord({ transcriptPath, events, sizeBytes = null }) {
  return {
    ts: events.length ? events[events.length - 1].ts : null,
    kind: 'K_transcript',
    transcript_path: transcriptPath,
    format: 'jsonl',
    event_count: events.length,
    size_bytes: sizeBytes ?? bytesOfEvents(events),
  };
}

export function bytesOfEvents(events) {
  return Buffer.byteLength(events.map(event => JSON.stringify(event)).join('\n') + (events.length ? '\n' : ''), 'utf8');
}

export function projectKindEvents(events, kind) {
  return events.filter(event => event.kind === kind);
}

export function assertLoopEmittedKinds(events) {
  const offenders = events
    .filter(event => !LOOP_EMITTED_KINDS.includes(event.kind))
    .map(event => event.kind);
  return { ok: offenders.length === 0, offenders };
}