import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { bahulamHome } from '../core/paths.mjs';

export const PROVIDERS = Object.freeze(['nvidia', 'deepseek']);

export function validateProviderKey(provider, value) {
  if (!PROVIDERS.includes(provider)) throw new Error('Choose NVIDIA or DeepSeek.');
  if (typeof value !== 'string' || value.length < 12 || value.length > 4096 || /[\s\x00-\x1f\x7f]/.test(value)) {
    throw new Error('Enter a valid API key (12–4096 characters, no spaces or controls).');
  }
  return value;
}

function locations(home) { return { dir: home, file: path.join(home, 'provider-keys.json') }; }
function ensureDirectory(dir) {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Provider-key directory is unsafe.');
    fs.chmodSync(dir, 0o700);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}

export function readProviderKeys(home = bahulamHome()) {
  const { file } = locations(home);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Provider-key file is unsafe.');
    if ((stat.mode & 0o077) !== 0) throw new Error('Provider-key file permissions are too broad.');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    const keys = {};
    for (const provider of PROVIDERS) {
      if (data[provider] !== undefined) keys[provider] = validateProviderKey(provider, data[provider]);
    }
    if (PROVIDERS.includes(data.activeProvider) && keys[data.activeProvider]) keys.activeProvider = data.activeProvider;
    return keys;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new Error('Could not read provider keys. Check the store and its permissions.');
  }
}

export function writeProviderKeys(keys, home = bahulamHome()) {
  const { dir, file } = locations(home);
  ensureDirectory(dir);
  const clean = {};
  for (const provider of PROVIDERS) {
    if (keys[provider] !== undefined) clean[provider] = validateProviderKey(provider, keys[provider]);
  }
  if (PROVIDERS.includes(keys.activeProvider) && clean[keys.activeProvider]) clean.activeProvider = keys.activeProvider;
  const temp = path.join(dir, `.provider-keys-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(temp, JSON.stringify(clean) + '\n', { mode: 0o600, flag: 'wx' });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  } catch {
    throw new Error('Could not save provider keys. Check directory permissions and free space.');
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

export function setProviderKey(provider, key, home = bahulamHome()) {
  validateProviderKey(provider, key);
  const keys = readProviderKeys(home);
  writeProviderKeys({ ...keys, [provider]: key, activeProvider: provider }, home);
}

export function removeProviderKey(provider, home = bahulamHome()) {
  if (!PROVIDERS.includes(provider)) throw new Error('Choose NVIDIA or DeepSeek.');
  const keys = readProviderKeys(home);
  delete keys[provider];
  if (keys.activeProvider === provider) delete keys.activeProvider;
  writeProviderKeys(keys, home);
}

export function selectProvider(provider, home = bahulamHome()) {
  const keys = readProviderKeys(home);
  if (!PROVIDERS.includes(provider) || !keys[provider]) throw new Error('No saved key for that provider. Use /connect to add one.');
  writeProviderKeys({ ...keys, activeProvider: provider }, home);
}

export function selectedProviderKey({ fromEnv = false, provider = null, home = bahulamHome(), env = process.env } = {}) {
  if (fromEnv) {
    const chosen = provider || env.BAHULAM_BYOK_PROVIDER;
    if (!PROVIDERS.includes(chosen)) throw new Error('Set --key-from-env nvidia|deepseek or BAHULAM_BYOK_PROVIDER.');
    const key = env[chosen === 'nvidia' ? 'BAHULAM_NVIDIA_API_KEY' : 'BAHULAM_DEEPSEEK_API_KEY'];
    return { provider: chosen, key: validateProviderKey(chosen, key) };
  }
  const keys = readProviderKeys(home);
  const chosen = provider || keys.activeProvider;
  if (!chosen || !keys[chosen]) return null;
  return { provider: chosen, key: keys[chosen] };
}
