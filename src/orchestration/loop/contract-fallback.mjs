import crypto from 'node:crypto';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { validateEventShape } from './transcript.mjs';

export const CONTRACT_KINDS = Object.freeze([
  'A_init', 'B_registry_row', 'C_agent_card', 'D_a2a_message', 'E_sandbox',
  'F_result', 'G_dep_recovery', 'H_oom', 'I_run', 'J_contract', 'K_transcript',
  'USER', 'tool-call.started', 'tool-call.output_chunk', 'dep.install_output_chunk',
]);

export function canonicalPayload(events) {
  return JSON.stringify(events);
}

export function payloadSha256(events) {
  return crypto.createHash('sha256').update(canonicalPayload(events), 'utf8').digest('hex');
}

export function structuralValidate(events) {
  const errors = [];
  events.forEach((event, index) => {
    const shape = validateEventShape(event);
    if (!shape.ok) errors.push(`event[${index}]: ${shape.errors.join('; ')}`);
  });
  if (!events.some(event => event.kind === 'USER')) errors.push('missing USER record');
  if (!events.some(event => event.kind === 'I_run')) errors.push('missing I_run record');
  if (!events.some(event => event.kind === 'K_transcript')) errors.push('missing K_transcript record');
  return errors;
}

export const contract = {
  async write({ runDir, runId, events, validate = null }) {
    const errors = validate ? validate(events) : structuralValidate(events);
    const payload = {
      run_id: runId,
      recorded_events: events,
    };
    const record = {
      ts: new Date().toISOString(),
      kind: 'J_contract',
      file_path: path.join(runDir, 'emission-contract.json'),
      schema_valid: errors.length === 0,
      validation_errors: errors,
      payload_sha256: payloadSha256(events),
      event_count: events.length,
    };
    await mkdir(runDir, { recursive: true });
    await writeFile(path.join(runDir, 'emission-contract.json'), `${JSON.stringify({ ...payload, J: record }, null, 2)}\n`, { mode: 0o600 });
    return record;
  },
};