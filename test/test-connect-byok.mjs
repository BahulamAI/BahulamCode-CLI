import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { parseArgs } from '../src/config/cli-args.mjs';
import { readProviderKeys, removeProviderKey, selectedProviderKey, selectProvider, setProviderKey, validateProviderKey } from '../src/auth/provider-keys.mjs';
import { byokHeaders, assertByokTransport, gatewayChatCompletionsUrl } from '../src/core/byok-transport.mjs';
import { renderModelRoutePicker, renderProviderPicker, runConnectCommand, pickModelRoute, pickByokProvider, pickSavedKeyAction, applyModelRouteSelection, promptProviderKey } from '../src/ui/connect.mjs';
import { BahulamStreamClient } from '../src/core/stream-client.mjs';
import { LocalAgent } from '../src/core/local-agent.mjs';

const sample = { nvidia: 'nvapi-test-key-123456', deepseek: 'sk-test-deepseek-123456' };
function home() { return fs.mkdtempSync(path.join(os.tmpdir(), 'bahulam-byok-test-')); }
function ui() {
  const input = new PassThrough(); input.isTTY = true; input.isRaw = false;
  input.setRawMode = value => { input.isRaw = value; };
  let text = '';
  const output = { columns: 90, write: value => { text += value; } };
  const rl = { pause() {}, resume() {} };
  return { input, output, rl, get text() { return text; } };
}

test('credential store uses 0700 directory, 0600 file and atomic replacement', () => {
  const dir = home();
  try {
    setProviderKey('nvidia', sample.nvidia, dir);
    const file = path.join(dir, 'provider-keys.json');
    const firstInode = fs.statSync(file).ino;
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    setProviderKey('deepseek', sample.deepseek, dir);
    assert.notEqual(fs.statSync(file).ino, firstInode);
    assert.deepEqual(fs.readdirSync(dir), ['provider-keys.json']);
    assert.deepEqual(readProviderKeys(dir), { nvidia: sample.nvidia, deepseek: sample.deepseek, activeProvider: 'deepseek' });
    removeProviderKey('deepseek', dir);
    assert.deepEqual(readProviderKeys(dir), { nvidia: sample.nvidia });
    selectProvider('nvidia', dir);
    assert.equal(selectedProviderKey({ home: dir }).provider, 'nvidia');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('malformed, broad-permission and symlink stores fail without exposing values', () => {
  const dir = home();
  try {
    const file = path.join(dir, 'provider-keys.json');
    fs.writeFileSync(file, JSON.stringify({ nvidia: sample.nvidia }), { mode: 0o644 });
    assert.throws(() => readProviderKeys(dir), error => !error.message.includes(sample.nvidia));
    fs.chmodSync(file, 0o600);
    fs.writeFileSync(file, '{bad');
    assert.throws(() => readProviderKeys(dir), /Could not read provider keys/);
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(dir, 'missing'), file);
    assert.throws(() => readProviderKeys(dir), /Could not read provider keys/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('provider validation and env fallback are explicit and scoped', () => {
  assert.throws(() => validateProviderKey('nvidia', 'short'));
  assert.throws(() => validateProviderKey('deepseek', 'secret with space'));
  assert.deepEqual(parseArgs(['--route', 'byok', '--key-from-env', 'deepseek', '-p', 'hello']), {
    ...parseArgs([]), route: 'byok', keyFromEnv: 'deepseek', prompt: 'hello',
  });
  assert.equal(parseArgs(['--key-from-env', '--print', 'hi']).keyFromEnv, true);
  const env = { BAHULAM_BYOK_PROVIDER: 'nvidia', BAHULAM_NVIDIA_API_KEY: sample.nvidia };
  assert.deepEqual(selectedProviderKey({ fromEnv: true, env }), { provider: 'nvidia', key: sample.nvidia });
  assert.throws(() => selectedProviderKey({ fromEnv: true, provider: 'deepseek', env }), error => !error.message.includes(sample.nvidia));
});

test('header is BYOK-only and key never appears in route metadata or body', async () => {
  const dir = home();
  const previous = process.env.BAHULAM_HOME;
  const previousFetch = globalThis.fetch;
  try {
    process.env.BAHULAM_HOME = dir;
    setProviderKey('nvidia', sample.nvidia, dir);
    assert.deepEqual(byokHeaders('platform'), {});
    assert.equal(byokHeaders('byok')['X-Bahulam-Byok-Key'], sample.nvidia);
    assert.equal(byokHeaders('byok')['X-Bahulam-Byok-Provider'], 'nvidia');
    assert.throws(() => assertByokTransport('http://example.com/v1/chat/completions'));
    assert.doesNotThrow(() => assertByokTransport('http://127.0.0.1:8000/v1/chat/completions'));
    let request;
    globalThis.fetch = async (_url, opts) => { request = opts; throw new Error('offline'); };
    const client = new BahulamStreamClient({ baseUrl: 'https://example.com', token: 'test-token', toolExecutor: {}, mode: 'remote' });
    const context = { model_route: 'byok' };
    for await (const _event of client.execute('hello', context)) { /* consume offline error */ }
    assert.equal(request.headers['X-Bahulam-Byok-Key'], sample.nvidia);
    assert.equal(request.headers['X-Bahulam-Byok-Provider'], 'nvidia');
    assert.equal(request.body.includes(sample.nvidia), false);
    assert.equal(JSON.stringify(context).includes(sample.nvidia), false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete process.env.BAHULAM_HOME; else process.env.BAHULAM_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gateway endpoint follows the selected Platform or provider-specific BYOK route', () => {
  assert.equal(gatewayChatCompletionsUrl('https://gateway.example', { route: 'platform' }),
    'https://gateway.example/v1/chat/completions');
  assert.equal(gatewayChatCompletionsUrl('https://gateway.example/v1/', { route: 'byok', provider: 'deepseek' }),
    'https://gateway.example/v1/providers/deepseek/chat/completions');
  assert.throws(() => gatewayChatCompletionsUrl('https://gateway.example/v1', { route: 'byok' }), /supported BYOK provider/);
});

test('centered picker, masked input and route switch keep key out of UI output', async () => {
  const dir = home();
  try {
    const frame = renderProviderPicker({ selected: 1, columns: 90 });
    assert.match(frame, /NVIDIA/);
    assert.match(frame, /❯ DeepSeek/);
    assert.ok(frame.split('\n')[0].startsWith(' '.repeat(13)));
    const terminal = ui();
    const routes = [];
    const running = runConnectCommand('', { ...terminal, home: dir, onRoute: route => routes.push(route) });
    setTimeout(() => terminal.input.write('\r'), 10);
    setTimeout(() => terminal.input.write(sample.nvidia + '\r'), 30);
    await running;
    assert.deepEqual(routes, ['byok']);
    assert.equal(readProviderKeys(dir).nvidia, sample.nvidia);
    assert.equal(terminal.text.includes(sample.nvidia), false);
    assert.match(terminal.text, /•/);
    await runConnectCommand('platform', { ...terminal, home: dir, onRoute: route => routes.push(route) });
    assert.equal(routes.at(-1), 'platform');
    await runConnectCommand('remove nvidia', { ...terminal, home: dir });
    assert.deepEqual(readProviderKeys(dir), {});
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('/model route picker presents only Platform and BYOK billing routes', () => {
  const dir = home();
  try {
    setProviderKey('deepseek', sample.deepseek, dir);
    const frame = renderModelRoutePicker({ selected: 1, currentRoute: 'byok', home: dir });
    assert.match(frame, /Platform · Bahulam credits/);
    assert.match(frame, /❯ BYOK · use your provider key  ✓ active/);
    assert.doesNotMatch(frame, /NVIDIA|DeepSeek/);
    assert.match(frame, /BYOK is billed by your provider/);
    assert.equal(frame.includes(sample.deepseek), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('/model can select a provider, add its key masked, and enter BYOK route', async () => {
  const dir = home();
  try {
    const terminal = ui();
    let route = null;
    const choosing = pickModelRoute({ ...terminal, home: dir, currentRoute: 'platform' });
    setTimeout(() => terminal.input.write('\x1b[B\r'), 10);
    const selectedRoute = await choosing;
    assert.equal(selectedRoute, 'byok');
    const choosingProvider = pickByokProvider({ ...terminal, home: dir });
    setTimeout(() => terminal.input.write('\x1b[B\r'), 10);
    const provider = await choosingProvider;
    assert.equal(provider, 'deepseek');
    const applying = applyModelRouteSelection(provider, {
      ...terminal,
      home: dir,
      onRoute: value => { route = value; },
    });
    setTimeout(() => terminal.input.write(sample.deepseek + '\r'), 10);
    assert.equal(await applying, true);
    assert.equal(route, 'byok');
    assert.equal(readProviderKeys(dir).activeProvider, 'deepseek');
    assert.equal(terminal.text.includes(sample.deepseek), false);
    assert.match(terminal.text, /provider bills model usage/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('/model BYOK lets the user replace a saved provider key', async () => {
  const dir = home();
  try {
    setProviderKey('nvidia', sample.nvidia, dir);
    const terminal = ui();
    const choosingAction = pickSavedKeyAction('nvidia', terminal);
    setTimeout(() => terminal.input.write('\x1b[B\r'), 10);
    assert.equal(await choosingAction, 'replace');

    let route = null;
    const replacing = applyModelRouteSelection('nvidia', {
      ...terminal,
      home: dir,
      replaceKey: true,
      onRoute: value => { route = value; },
    });
    setTimeout(() => terminal.input.write('nvapi-replacement-key-654321\r'), 10);
    assert.equal(await replacing, true);
    assert.equal(readProviderKeys(dir).nvidia, 'nvapi-replacement-key-654321');
    assert.equal(route, 'byok');
    assert.equal(terminal.text.includes('nvapi-replacement-key-654321'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('invalid key input reports a clean error and saves nothing', async () => {
  const dir = home();
  try {
    const terminal = ui();
    const running = runConnectCommand('', { ...terminal, home: dir });
    setTimeout(() => terminal.input.write('\r'), 10);
    setTimeout(() => terminal.input.write('short\r'), 30);
    await running;
    assert.deepEqual(readProviderKeys(dir), {});
    assert.match(terminal.text, /API key must be/);
    assert.equal(terminal.text.includes('short'), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('interactive /connect fails promptly without a TTY', async () => {
  const terminal = ui();
  terminal.input.isTTY = false;
  await runConnectCommand('', terminal);
  assert.match(terminal.text, /Interactive \/connect requires a TTY|Could not update provider key/);
});

test('real readline keeps masked key out of its history and terminal output', async () => {
  const input = new PassThrough(); input.isTTY = true; input.isRaw = false;
  input.setRawMode = value => { input.isRaw = value; };
  const output = new PassThrough(); output.isTTY = true; output.columns = 80;
  let printed = '';
  output.on('data', chunk => { printed += chunk.toString(); });
  const rl = createInterface({ input, output, terminal: true, historySize: 100 });
  try {
    const pending = promptProviderKey('nvidia', { input, output, rl });
    setTimeout(() => input.write(sample.nvidia + '\r'), 10);
    assert.equal(await pending, sample.nvidia);
    assert.equal(printed.includes(sample.nvidia), false);
    assert.equal(rl.history.some(item => item.includes(sample.nvidia)), false);
  } finally { rl.close(); }
});

test('local gateway call forwards key in header and scrubs transport errors', async () => {
  const dir = home();
  const previous = process.env.BAHULAM_HOME;
  const previousFetch = globalThis.fetch;
  try {
    process.env.BAHULAM_HOME = dir;
    setProviderKey('deepseek', sample.deepseek, dir);
    let request;
    globalThis.fetch = async (url, opts) => {
      request = { url, ...opts };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: 'ok' } }], usage: {} }) };
    };
    const agent = new LocalAgent({ model: 'deepseek-chat', gatewayUrl: 'https://gateway.example', gatewayToken: 'token', routePreference: 'byok', toolExecutor: {} });
    await agent._callGateway('system', [], [], 'deepseek-chat');
    assert.equal(request.headers['X-Bahulam-Byok-Key'], sample.deepseek);
    assert.equal(request.headers['X-Bahulam-Byok-Provider'], 'deepseek');
    assert.equal(request.headers['X-Bahulam-Model-Route'], 'byok');
    assert.equal(request.url, 'https://gateway.example/v1/providers/deepseek/chat/completions');
    assert.equal(request.body.includes(sample.deepseek), false);
    globalThis.fetch = async () => { throw new Error(`echo ${sample.deepseek}`); };
    await assert.rejects(() => agent._callGateway('system', [], [], 'deepseek-chat'), error => !error.message.includes(sample.deepseek));
  } finally {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete process.env.BAHULAM_HOME; else process.env.BAHULAM_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('remote stream scrubs echoed key from network errors and SSE events', async () => {
  const dir = home();
  const previous = process.env.BAHULAM_HOME;
  const previousFetch = globalThis.fetch;
  try {
    process.env.BAHULAM_HOME = dir;
    setProviderKey('nvidia', sample.nvidia, dir);
    globalThis.fetch = async () => { throw new Error(`echo ${sample.nvidia}`); };
    const client = new BahulamStreamClient({ baseUrl: 'https://example.com', token: 'token', toolExecutor: {}, mode: 'remote' });
    const events = [];
    for await (const event of client.execute('hello', { model_route: 'byok' })) events.push(event);
    assert.equal(JSON.stringify(events).includes(sample.nvidia), false);
    const echoed = [];
    for await (const event of client._handleStreamEvent({ event: 'error', data: { message: sample.nvidia } })) echoed.push(event);
    assert.equal(JSON.stringify(echoed).includes(sample.nvidia), false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete process.env.BAHULAM_HOME; else process.env.BAHULAM_HOME = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
