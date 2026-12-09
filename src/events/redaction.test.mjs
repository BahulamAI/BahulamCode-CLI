import test from 'node:test';
import assert from 'node:assert/strict';
import { Redactor, defaultRedactor } from './redaction.mjs';

test('exact registered secret values are redacted everywhere', () => {
  const r = new Redactor({ values: [{ value: 'SECRET-peer-token-0001', label: 'peer' }] });
  assert.equal(r.text('hello SECRET-peer-token-0001 world'), 'hello <redacted:peer> world');
  assert.equal(r.text('SECRET-peer-token-0001SECRET-peer-token-0001'), '<redacted:peer><redacted:peer>');
  const out = r.deep({ a: ['x SECRET-peer-token-0001'], b: { c: 'SECRET-peer-token-0001!' } });
  assert.equal(out.a[0], 'x <redacted:peer>');
  assert.equal(out.b.c, '<redacted:peer>!');
});

test('authorization bearer header values are redacted', () => {
  assert.equal(
    defaultRedactor.text('Authorization: Bearer abcdefGHIJKLMNOP='),
    'Authorization: Bearer <redacted>',
  );
  assert.equal(
    defaultRedactor.text('AUTHORIZATION=BEARER 1234567890abcdef'),
    'AUTHORIZATION=BEARER <redacted>',
  );
});

test('x-bahulam-local-token values are redacted in all common forms', () => {
  const r = new Redactor();
  assert.equal(r.text('x-bahulam-local-token: faketoken123'), 'x-bahulam-local-token: <redacted>');
  assert.equal(r.text('X-BAHULAM-LOCAL-TOKEN=fake.aaa.bbb'), 'X-BAHULAM-LOCAL-TOKEN=<redacted>');
  assert.equal(r.text("-H 'x-bahulam-local-token: faketoken123'"), "-H 'x-bahulam-local-token: <redacted>'");
  assert.equal(r.text('-H "x-bahulam-local-token: faketoken123"'), '-H "x-bahulam-local-token: <redacted>"');
});

test('peer_token assignments are redacted', () => {
  const r = new Redactor();
  assert.equal(r.text('peer_token=abc.def.ghi'), 'peer_token=<redacted>');
  assert.equal(r.text('peer token : "some-token-value"'), 'peer token : "<redacted>"');
});

test('user:password in URLs and credential query params are redacted', () => {
  const r = new Redactor();
  assert.equal(r.text('https://user:pass@example.com/x'), 'https://user:<redacted>@example.com/x');
  assert.equal(r.text('https://h/?token=omgsecret&x=1'), 'https://h/?token=<redacted>&x=1');
  assert.equal(r.text('https://h/?api_key=omgsecret'), 'https://h/?api_key=<redacted>');
  assert.equal(r.text('wss://a/?access_token=zzz'), 'wss://a/?access_token=<redacted>');
});

test('sk- style api keys are redacted', () => {
  assert.equal(defaultRedactor.text('key=sk-abcdefghijklmnopqrstuvwxyz01'), 'key=<redacted>');
});

test('non-secret text is unchanged', () => {
  const text = 'python3 -m pip install requests\nok.env configured';
  assert.equal(defaultRedactor.text(text), text);
});

test('redaction is idempotent', () => {
  const once = defaultRedactor.text('x-bahulam-local-token: faketoken123');
  assert.equal(defaultRedactor.text(once), once);
});

test('numbers and booleans pass through deep() unchanged', () => {
  const r = new Redactor();
  assert.deepEqual(r.deep({ a: 1, b: true, c: null }), { a: 1, b: true, c: null });
});