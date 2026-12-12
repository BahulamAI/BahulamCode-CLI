import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bahulamHome } from '../core/paths.mjs';
import { defaultRedactor } from '../events/redaction.mjs';

const tokenPath = () => path.join(bahulamHome(), 'factory', 'peer.token');

/**
 * Peer token lifecycle (a2a-surface/v1.0 auth, AC-B1/AC-B5).
 * The token VALUE is never logged, printed, or returned by any function here;
 * exported helpers expose presence/validity results only. The logging redaction
 * filter (AC-B5) treats this value as credential #1.
 */

/**
 * Ensure ~/.bahulam/factory/peer.token (0600) exists with a fresh 256-bit
 * token; never overwrites an existing issued token.
 * @returns {{issued: boolean, present: boolean, valid: boolean}}
 */
export function ensureWorkbenchPeerToken() {
    const file = tokenPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    let issued = false;
    try {
        fs.writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
        issued = true;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        // The value itself is never read into logs; only validity is observed.
    }
    const valid = Boolean(readWorkbenchPeerToken());
    if (!valid) throw new Error('The Workbench peer token is invalid.');
    return { issued, present: true, valid };
}

export function readWorkbenchPeerToken() {
    try {
        const token = fs.readFileSync(tokenPath(), 'utf8').trim();
        if (!/^[a-f0-9]{64}$/.test(token)) return null;
        // EmissionCore uses this shared redactor for records and transcripts.
        // Register the exact value so even unlabeled occurrences are removed.
        defaultRedactor.registerValue(token, 'peer-token');
        return token;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

/** Presence/validity state for the A-record `peer_token_issued` field. */
export function peerTokenState() {
    const token = readWorkbenchPeerToken();
    if (!token) return 'missing';
    return 'valid';
}

/** Side-channel-safe compare (timingSafeEqual unchanged — a2a-surface/v1.0). */
export function matchesWorkbenchPeerToken(expected, header) {
    if (typeof header !== 'string' || header.length !== expected.length) return false;
    const supplied = Buffer.from(header);
    const secret = Buffer.from(expected);
    return supplied.length === secret.length && timingSafeEqual(supplied, secret);
}

/**
 * Replace any occurrence of the local peer token in display text with a
 * redaction literal. Returns the input unchanged when no token is issued.
 */
export function redactPeerToken(text) {
    const token = readWorkbenchPeerToken();
    if (!token || typeof text !== 'string') return text;
    return String(text).replaceAll(token, '<peer-token-redacted>');
}
