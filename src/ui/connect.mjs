import { emitKeypressEvents } from 'node:readline';
import { PROVIDERS, readProviderKeys, removeProviderKey, selectProvider, setProviderKey, validateProviderKey } from '../auth/provider-keys.mjs';

const labels = { nvidia: 'NVIDIA', deepseek: 'DeepSeek' };

export function connectStatus(home) {
  const keys = readProviderKeys(home);
  return PROVIDERS.map(provider => `${labels[provider]}: ${keys[provider] ? 'saved' : 'not saved'}${keys.activeProvider === provider ? ' · selected' : ''}`).join('  |  ');
}

export function renderProviderPicker({ selected = 0, columns = 80, status = '' } = {}) {
  const width = Math.max(38, Math.min(64, columns - 4));
  const pad = Math.max(0, Math.floor((columns - width) / 2));
  const line = value => ' '.repeat(pad) + '│ ' + value.padEnd(width - 4) + ' │';
  const rows = [
    ' '.repeat(pad) + '╭' + '─'.repeat(width - 2) + '╮',
    line('Connect your own model key'),
    line('Choose a provider · ↑↓ select · Enter confirm · Esc cancel'),
    line(''),
    ...PROVIDERS.map((provider, i) => line(`${i === selected ? '❯' : ' '} ${labels[provider]}${status.includes(`${labels[provider]}: saved`) ? '  ✓ saved' : ''}`)),
    line(''),
    line('Keys stay in ~/.bahulam/provider-keys.json'),
    ' '.repeat(pad) + '╰' + '─'.repeat(width - 2) + '╯',
  ];
  return rows.join('\n');
}

const MODEL_ROUTE_OPTIONS = ['platform', 'byok'];

export function renderModelRoutePicker({ selected = 0, currentRoute = 'platform', home } = {}) {
  const width = 66;
  const line = value => `│ ${value.padEnd(width - 4)} │`;
  const rows = [
    `╭${'─'.repeat(width - 2)}╮`,
    line('Choose where model requests are billed'),
    line('Platform uses Bahulam credits · BYOK is billed by your provider'),
    line(''),
    ...MODEL_ROUTE_OPTIONS.map((route, index) => {
      const active = currentRoute === route;
      const label = route === 'platform' ? 'Platform · Bahulam credits' : 'BYOK · use your provider key';
      return line(`${index === selected ? '❯' : ' '} ${label}${active ? '  ✓ active' : ''}`);
    }),
    line(''),
    line('Enter select · Esc cancel'),
    `╰${'─'.repeat(width - 2)}╯`,
  ];
  return rows.join('\n');
}

export async function pickModelRoute({ input = process.stdin, output = process.stderr, rl = null, home, currentRoute = 'platform' } = {}) {
  let selected = MODEL_ROUTE_OPTIONS.indexOf(currentRoute) === 1 ? 1 : 0;
  const render = () => output.write(`\r\x1b[2J\x1b[H${renderModelRoutePicker({ selected, currentRoute, home })}\n`);
  return collectKeys({ input, output, rl, render, onKey(char, key) {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return null;
    if (key.name === 'up' || key.name === 'down' || key.name === 'tab') {
      selected = (selected + 1) % MODEL_ROUTE_OPTIONS.length;
      render();
    }
    if (key.name === 'return' || key.name === 'enter') return MODEL_ROUTE_OPTIONS[selected];
    return undefined;
  } });
}

export async function pickByokProvider({ input = process.stdin, output = process.stderr, rl = null, home } = {}) {
  const options = PROVIDERS;
  let selected = Math.max(0, options.indexOf(readProviderKeys(home).activeProvider));
  const render = () => {
    const keys = readProviderKeys(home);
    output.write(`\r\x1b[2J\x1b[H╭${'─'.repeat(62)}╮\n`);
    output.write(`│ Choose your BYOK provider${' '.repeat(37)}│\n`);
    for (const [index, provider] of options.entries()) {
      const saved = keys[provider] ? ' · key saved' : ' · key needed';
      output.write(`│ ${index === selected ? '❯' : ' '} ${labels[provider]}${saved}${' '.repeat(Math.max(0, 50 - labels[provider].length - saved.length))}│\n`);
    }
    output.write(`│ Enter select · Esc cancel${' '.repeat(36)}│\n╰${'─'.repeat(62)}╯\n`);
  };
  return collectKeys({ input, output, rl, render, onKey(_char, key) {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return null;
    if (['up', 'down', 'tab'].includes(key.name)) { selected = (selected + 1) % options.length; render(); }
    if (key.name === 'return' || key.name === 'enter') return options[selected];
    return undefined;
  } });
}

export async function pickSavedKeyAction(provider, { input = process.stdin, output = process.stderr, rl = null } = {}) {
  const options = ['use', 'replace'];
  let selected = 0;
  const render = () => {
    const title = `${labels[provider]} key is saved`;
    const line = value => `│ ${value.padEnd(54)} │`;
    output.write(`\r\x1b[2J\x1b[H╭${'─'.repeat(58)}╮\n`);
    output.write(`${line(title)}\n`);
    output.write(`${line('Choose whether to keep it or enter a replacement:')}\n`);
    output.write(`${line('')}\n`);
    output.write(`${line(`${selected === 0 ? '❯' : ' '} Use saved key`)}\n`);
    output.write(`${line(`${selected === 1 ? '❯' : ' '} Replace saved key`)}\n`);
    output.write(`${line('Enter select · Esc cancel')}\n╰${'─'.repeat(58)}╯\n`);
  };
  return collectKeys({ input, output, rl, render, onKey(_char, key) {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return null;
    if (['up', 'down', 'tab'].includes(key.name)) { selected = (selected + 1) % options.length; render(); }
    if (key.name === 'return' || key.name === 'enter') return options[selected];
    return undefined;
  } });
}

export async function applyModelRouteSelection(provider, { input = process.stdin, output = process.stderr, rl = null, home, replaceKey = false, keyValue, onRoute = () => {} } = {}) {
  if (provider === 'platform') {
    onRoute('platform');
    output.write('Platform route selected. Saved provider keys remain available.\n');
    return true;
  }
  if (!PROVIDERS.includes(provider)) return false;
  try {
    if (!readProviderKeys(home)[provider] || replaceKey) {
      const key = keyValue === undefined ? await promptProviderKey(provider, { input, output, rl }) : keyValue;
      if (key === null) return false;
      validateProviderKey(provider, key);
      setProviderKey(provider, key, home);
    } else {
      selectProvider(provider, home);
    }
    onRoute('byok');
    output.write(`${labels[provider]} BYOK selected. Your provider bills model usage.\n`);
    return true;
  } catch {
    output.write('Could not select this route. Check the key format and local key-store permissions.\n');
    return false;
  }
}

async function collectKeys({ input, output, rl, render, onKey }) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') throw new Error('Interactive /connect requires a TTY. Use --key-from-env for CI.');
  const previousRaw = Boolean(input.isRaw);
  rl?.pause();
  // readline still records keypresses while paused; detach its listeners so
  // the secret cannot enter in-memory history or be echoed by the composer.
  const existingKeypressListeners = input.listeners('keypress');
  for (const listener of existingKeypressListeners) input.off('keypress', listener);
  emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  output.write('\x1b[?1049h\x1b[?25l');
  try {
    render();
    return await new Promise(resolve => {
      function keypress(char, key = {}) {
        const result = onKey(char, key, render);
        if (result !== undefined) {
          input.off('keypress', keypress);
          resolve(result);
        }
      }
      input.on('keypress', keypress);
    });
  } finally {
    output.write('\x1b[?25h\x1b[?1049l');
    input.setRawMode(previousRaw);
    for (const listener of existingKeypressListeners) input.on('keypress', listener);
    rl?.resume();
  }
}

export async function pickProvider({ input = process.stdin, output = process.stderr, rl = null, home } = {}) {
  let selected = 0;
  const render = () => output.write(`\r\x1b[2J\x1b[H${renderProviderPicker({ selected, columns: output.columns || 80, status: connectStatus(home) })}\n`);
  return collectKeys({ input, output, rl, render, onKey(char, key) {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return null;
    if (key.name === 'up' || key.name === 'down' || key.name === 'tab') {
      selected = (selected + 1) % PROVIDERS.length;
      render();
    }
    if (key.name === 'return' || key.name === 'enter') return PROVIDERS[selected];
    return undefined;
  } });
}

export async function promptProviderKey(provider, { input = process.stdin, output = process.stderr, rl = null } = {}) {
  let value = '';
  const render = () => {
    const width = Math.max(20, output.columns || 80);
    const label = `${labels[provider]} API key`;
    const offset = ' '.repeat(Math.max(0, Math.floor((width - label.length) / 2)));
    output.write(`\r\x1b[2J\x1b[H${offset}${label}\n${offset}Paste key, Enter to save, Esc to cancel\n\n${offset}${'•'.repeat(Math.min(value.length, 48))}\n`);
  };
  return collectKeys({ input, output, rl, render, onKey(char, key) {
    if (key.name === 'escape' || (key.ctrl && key.name === 'c')) return null;
    if (key.name === 'backspace' || key.name === 'delete') { value = value.slice(0, -1); render(); return undefined; }
    if (key.name === 'return' || key.name === 'enter') return value;
    if (char && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f]/.test(char)) { value += char; render(); }
    return undefined;
  } });
}

export async function runConnectCommand(rest, { input = process.stdin, output = process.stderr, rl = null, home, onRoute = () => {} } = {}) {
  const args = String(rest || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  const action = args[0];
  try {
    if (action === 'status') { output.write(`${connectStatus(home)}\n`); return; }
    if (action === 'platform') { onRoute('platform'); output.write('Platform route selected. Saved keys remain available.\n'); return; }
    if (action === 'remove' && args.length === 2 && PROVIDERS.includes(args[1])) {
      const selected = readProviderKeys(home).activeProvider === args[1];
      removeProviderKey(args[1], home);
      if (selected) onRoute('platform');
      output.write(`${labels[args[1]]} key removed.${selected ? ' Platform route selected.' : ''}\n`);
      return;
    }
    if (action === 'use' && args.length === 2 && PROVIDERS.includes(args[1])) {
      selectProvider(args[1], home);
      onRoute('byok');
      output.write(`${labels[args[1]]} key selected for BYOK.\n`);
      return;
    }
    if (args.length) { output.write('Usage: /connect [status | platform | use nvidia|deepseek | remove nvidia|deepseek]\n'); return; }
    const provider = await pickProvider({ input, output, rl, home });
    if (!provider) { output.write('Connection cancelled.\n'); return; }
    const key = await promptProviderKey(provider, { input, output, rl });
    if (key === null) { output.write('Connection cancelled.\n'); return; }
    try { validateProviderKey(provider, key); }
    catch { output.write('API key must be 12–4096 characters with no spaces or control characters.\n'); return; }
    setProviderKey(provider, key, home);
    onRoute('byok');
    output.write(`${labels[provider]} key saved. BYOK route selected.\n`);
  } catch (error) {
    output.write(error?.message?.startsWith('Interactive /connect requires a TTY')
      ? 'Interactive /connect requires a TTY. Use --route byok --key-from-env for CI.\n'
      : 'Could not update provider key. Check key format, store permissions, and available space.\n');
  }
}
