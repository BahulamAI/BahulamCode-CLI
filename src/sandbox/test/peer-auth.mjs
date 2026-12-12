import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'peer-auth-'));
process.env.BAHULAM_HOME = path.join(dir, 'home');

const {
    ensureWorkbenchPeerToken, readWorkbenchPeerToken, matchesWorkbenchPeerToken, peerTokenState, redactPeerToken,
} = await import('../../factory/peer-auth.mjs');
const { defaultRedactor } = await import('../../events/redaction.mjs');

test('ensureWorkbenchPeerToken issues once (0600) and reports status (value never returned by status)', () => {
    const first = ensureWorkbenchPeerToken();
    assert.equal(first.issued, true);
    assert.equal(first.present, true);
    const token = readWorkbenchPeerToken();
    assert.match(token, /^[a-f0-9]{64}$/);
    const file = path.join(process.env.BAHULAM_HOME, 'factory', 'peer.token');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const second = ensureWorkbenchPeerToken();
    assert.equal(second.issued, false);
    assert.equal(readWorkbenchPeerToken(), token, 'existing issued token untouched');
    assert.equal(peerTokenState(), 'valid');
});

test('timingSafeEqual compare matches only exact peer tokens', () => {
    const token = readWorkbenchPeerToken();
    assert.equal(matchesWorkbenchPeerToken(token, token), true);
    assert.equal(matchesWorkbenchPeerToken(token, 'a'.repeat(64)), false);
    assert.equal(matchesWorkbenchPeerToken(token, 'short'), false);
    assert.equal(matchesWorkbenchPeerToken(token, null), false);
});

test('redactPeerToken strips the token value from display text', () => {
    const token = readWorkbenchPeerToken();
    const dirty = `header X-Bahulam-Workbench-Peer: ${token} and more`;
    const clean = redactPeerToken(dirty);
    assert.ok(!clean.includes(token));
    assert.ok(clean.includes('<peer-token-redacted>'));
});

test('shared event redactor removes an unlabeled peer token value', () => {
    const token = readWorkbenchPeerToken();
    const redacted = defaultRedactor.text(`raw value ${token} in tool output`);
    assert.ok(!redacted.includes(token));
    assert.match(redacted, /<redacted:peer-token>/);
});
