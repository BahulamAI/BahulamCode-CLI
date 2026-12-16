import assert from 'node:assert/strict';

const originalEnv = { ...process.env };

async function loadResolver() {
  return await import(`../src/core/backend-url.mjs?case=${Date.now()}-${Math.random()}`);
}

async function withEnv(env, fn) {
  process.env = { ...originalEnv, ...env };
  try {
    await fn();
  } finally {
    process.env = { ...originalEnv };
  }
}

// Legacy 'treetop' env now falls back to production (dev URL removed for open-source)
await withEnv({ BAHULAM_ENV: 'treetop' }, async () => {
  const { resolveBackendUrl, resolveWebUrl } = await loadResolver();
  assert.equal(resolveBackendUrl(), 'https://api.bahulam.ai');
  assert.equal(resolveWebUrl(), 'https://bahulam.ai');
});

await withEnv({ BAHULAM_ENV: 'development' }, async () => {
  const { resolveBackendUrl, resolveWebUrl } = await loadResolver();
  assert.equal(resolveBackendUrl(), 'https://api.bahulam.ai');
  assert.equal(resolveWebUrl(), 'https://bahulam.ai');
});

await withEnv({ BAHULAM_ENV: 'production' }, async () => {
  const { resolveBackendUrl, resolveWebUrl } = await loadResolver();
  assert.equal(resolveBackendUrl(), 'https://api.bahulam.ai');
  assert.equal(resolveWebUrl(), 'https://bahulam.ai');
});

await withEnv({
  BAHULAM_ENV: 'development',
  BAHULAM_BACKEND_URL: 'https://example.test/backend/',
  BAHULAM_WEB_URL: 'https://example.test/web/',
}, async () => {
  const { resolveBackendUrl, resolveWebUrl } = await loadResolver();
  assert.equal(resolveBackendUrl(), 'https://example.test/backend');
  assert.equal(resolveWebUrl(), 'https://example.test/web');
});

console.log('backend-url resolver tests passed');
