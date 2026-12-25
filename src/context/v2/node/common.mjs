import { createHash } from 'node:crypto';
import fs from 'node:fs';
// Serialization and case folding are part of the original V2 index identity.
const folds = JSON.parse(fs.readFileSync(new URL('./assets/casefold.json', import.meta.url)));
export const casefold = text => Array.from(text, c => folds[c] ?? c).join('');
export const sha = value => createHash('sha256').update(value).digest('hex');
export const compare = (a, b) => {
    const x = Array.from(a, c => c.codePointAt(0)), y = Array.from(b, c => c.codePointAt(0));
    for (let i = 0; i < Math.min(x.length, y.length); i++)
        if (x[i] !== y[i])
            return x[i] - y[i];
    return x.length - y.length;
};
export function pythonJSON(value, { ascii = true, spaced = false, sorted = true } = {}) {
    const colon = spaced ? ': ' : ':', comma = spaced ? ', ' : ',';
    const encode = item => {
        if (typeof item === 'string') {
            let out = JSON.stringify(item);
            if (ascii)
                out = out.replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
            return out;
        }
        if (Array.isArray(item))
            return '[' + item.map(encode).join(comma) + ']';
        if (item && typeof item === 'object') {
            let keys = Object.keys(item);
            if (sorted)
                keys = keys.sort(compare);
            return '{' + keys.map(k => encode(k) + colon + encode(item[k])).join(comma) + '}';
        }
        if (item === undefined || (typeof item === 'number' && !Number.isFinite(item)))
            throw new Error('Invalid V2 JSON value');
        return JSON.stringify(item);
    };
    return encode(value);
}
export const canonical = value => pythonJSON(value);
export const key = (...values) => sha(canonical(values));
export const stable = (...values) => sha(pythonJSON(values, { ascii: false, spaced: true }));
export const fail = (message, code = 'INVALID') => Object.assign(new Error(message), { code: 'ERR_KNOWLEDGE_ENGINE_' + code });
export function safePath(file) {
    return typeof file === 'string' && file.length > 0 && !/[\\:\x00-\x1f\ud800-\udfff]/u.test(file)
        && file.split('/').every(part => part && part !== '.' && part !== '..');
}
export function sourceLines(text) {
    const rows = text.split('\n');
    const last = rows.pop();
    return [...rows.map(row => row + '\n'), ...(last ? [last] : [])];
}
export function splitLines(text) {
    if (!text)
        return [];
    const rows = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
    if (rows.at(-1) === '')
        rows.pop();
    return rows;
}
export const strictText = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
