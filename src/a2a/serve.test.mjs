import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCard } from './serve.mjs';
import { injectPublisher, RECORDS } from '../sandbox/bus-bridge.mjs';

// AC-9: agent cards + skills. `agentSkills` is module-private in serve.mjs;
// its three branches (worker / orchestrator / workflow fallback) are exercised
// deterministically through the exported `buildAgentCard`. The C_agent_card
// emission (GAP-13) is captured through a deterministic injected publisher so
// no real event-bus resolution happens during the test.

let emitted = [];

beforeEach(() => {
  emitted = [];
  injectPublisher((type, fields) => emitted.push({ type, fields }));
});

afterEach(() => {
  injectPublisher(null);
});

test('buildAgentCard: worker card has non-empty skills[] + workbench capabilities', () => {
  const card = buildAgentCard({ agent: 'worker', host: '127.0.0.1', port: 8777 });

  assert.equal(card.name, 'Bahulam agent:worker');
  assert.ok(card.description.includes("Bahulam agent 'worker'"));
  assert.equal(card.skills.length, 4);
  assert.deepEqual(card.skills.map((s) => s.id), [
    'repository.inspect',
    'repository.change',
    'sandbox.exec',
    'a2a.send-message',
  ]);
  for (const s of card.skills) {
    assert.equal(typeof s.id, 'string');
    assert.equal(typeof s.name, 'string');
    assert.ok(Array.isArray(s.tags), 'skills carry tags');
  }
  assert.equal(card.capabilities.streaming, true);
  assert.equal(card.capabilities.pushNotifications, false);
  assert.deepEqual(card.capabilities.extensions, ['workbench:repository-agent', 'workbench:sandbox-exec']);
  assert.equal(card.capabilities.extendedAgentCard, false);
});

test('buildAgentCard marks local Workbench agents so startup does not reuse non-local servers', () => {
  const card = buildAgentCard({ agent: 'orchestrator', host: '127.0.0.1', port: 8777, local: true });
  assert.ok(card.capabilities.extensions.includes('workbench:local'));
});

test('buildAgentCard: orchestrator card has coordination skills + capabilities', () => {
  const card = buildAgentCard({ agent: 'orchestrator', host: '127.0.0.1', port: 8777 });

  assert.equal(card.name, 'Bahulam agent:orchestrator');
  assert.deepEqual(card.skills.map((s) => s.id), [
    'workbench.coordinate',
    'a2a.route',
    'workbench.status',
  ]);
  assert.deepEqual(card.capabilities.extensions, ['workbench:coordinate', 'workbench:delegate']);
});

test('buildAgentCard: workflow fallback card maps the workflow skill deterministically', () => {
  const card = buildAgentCard({ workflow: 'w1', host: '127.0.0.1', port: 8777 });

  assert.equal(card.name, 'Bahulam workflow:w1');
  assert.equal(card.skills.length, 1);
  assert.equal(card.skills[0].id, 'workflow.w1');
  assert.deepEqual(card.capabilities.extensions, ['bahulam:workflow']);
});

test('buildAgentCard: supportedInterfaces + provider + modes follow the a2a-surface v1.0 shape', () => {
  const card = buildAgentCard({ agent: 'worker', host: '10.0.0.5', port: 8888 });

  assert.equal(card.supportedInterfaces.length, 1);
  const iface = card.supportedInterfaces[0];
  assert.equal(iface.url, 'http://10.0.0.5:8888/');
  assert.equal(iface.protocolBinding, 'JSONRPC');
  assert.equal(iface.tenant, '');
  assert.equal(typeof iface.protocolVersion, 'string');
  assert.ok(iface.protocolVersion.length > 0);
  assert.equal(card.provider.organization, 'Bahulam');
  assert.equal(card.version, '1.0.0');
  assert.deepEqual(card.defaultInputModes, ['text']);
  assert.deepEqual(card.defaultOutputModes, ['text']);
});

test('buildAgentCard: emits C_agent_card with skills + capabilities (GAP-13)', async () => {
  buildAgentCard({ agent: 'worker', host: '127.0.0.1', port: 8777 });
  // publishRecord is fire-and-forget; flush the microtask/macrotask boundary.
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].type, RECORDS.C_AGENT_CARD);
  assert.equal(emitted[0].fields.agent_slug, 'worker');
  assert.ok(Array.isArray(emitted[0].fields.skills));
  assert.equal(emitted[0].fields.skills.length, 4);
  assert.equal(typeof emitted[0].fields.capabilities, 'object');
  assert.equal(emitted[0].fields.capabilities.streaming, true);
});
