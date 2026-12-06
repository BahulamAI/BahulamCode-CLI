import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { bahulamHome } from '../core/paths.mjs';

const tokenPath = () => path.join(bahulamHome(), 'factory', 'peer.token');

export function ensureWorkbenchPeerToken() {
    const file = tokenPath();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
        fs.writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    if (!readWorkbenchPeerToken()) throw new Error('The Workbench peer token is invalid.');
}

export function readWorkbenchPeerToken() {
    try {
        const token = fs.readFileSync(tokenPath(), 'utf8').trim();
        return /^[a-f0-9]{64}$/.test(token) ? token : null;
    } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
    }
}

export function matchesWorkbenchPeerToken(expected, header) {
    if (typeof header !== 'string' || header.length !== expected.length) return false;
    const supplied = Buffer.from(header);
    const secret = Buffer.from(expected);
    return supplied.length === secret.length && timingSafeEqual(supplied, secret);
}
