import fs from 'node:fs';
import { sha, fail } from './common.mjs';
export const TOKENIZER_SHA = 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66';
const chinese = cp => [[0x4e00, 0x9fff], [0x3400, 0x4dbf], [0x20000, 0x2a6df], [0x2a700, 0x2b73f],
    [0x2b740, 0x2b81f], [0x2b820, 0x2ceaf], [0xf900, 0xfaff], [0x2f800, 0x2fa1f]].some(([a, b]) => cp >= a && cp <= b);
const punctuation = c => /\p{P}/u.test(c) || /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/.test(c);
/** Original pinned BERT normalization + greedy WordPiece, no postprocessor. */
export class PinnedWordPiece {
    constructor(location = new URL('./assets/tokenizer.json', import.meta.url)) {
        const bytes = fs.readFileSync(location);
        if (bytes.length !== 711396 || sha(bytes) !== TOKENIZER_SHA)
            throw fail('V2 tokenizer asset differs from the original pin.', 'INTEGRITY');
        this.asset = JSON.parse(bytes);
        this.vocab = this.asset.model.vocab;
        this.special = new Map(this.asset.added_tokens.map(t => [t.content, t.id]));
        this.identity = Object.freeze({ name: 'BAAI/bge-small-en-v1.5', revision: '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a',
            asset_sha256: TOKENIZER_SHA, runtime: 'node-wordpiece-v1', serialization: 'pinned-line-span-v1' });
    }
    encode(text) {
        const ids = [];
        for (const segment of text.split(/(\[PAD\]|\[UNK\]|\[CLS\]|\[SEP\]|\[MASK\])/)) {
            if (this.special.has(segment)) {
                ids.push(this.special.get(segment));
                continue;
            }
            let normalized = '';
            for (const c of segment) {
                const cp = c.codePointAt(0);
                if (cp === 0 || cp === 0xfffd || (/[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u.test(c) && !/[\t\n\r]/.test(c)))
                    continue;
                if (/[\t\n\r ]|\p{Zs}/u.test(c))
                    normalized += ' ';
                else
                    normalized += chinese(cp) ? ' ' + c + ' ' : c;
            }
            // Rust's lowercase mapping is per code point (no contextual final sigma).
            normalized = Array.from(normalized, c => c.toLowerCase()).join('').normalize('NFD').replace(/\p{Mn}/gu, '');
            const words = [];
            let word = '';
            for (const c of normalized) {
                if (/\s/u.test(c) || punctuation(c)) {
                    if (word)
                        words.push(word);
                    word = '';
                    if (punctuation(c))
                        words.push(c);
                }
                else
                    word += c;
            }
            if (word)
                words.push(word);
            for (const token of words) {
                const chars = Array.from(token), pieces = [];
                let start = 0, unknown = chars.length > 100;
                while (!unknown && start < chars.length) {
                    let end = chars.length, found;
                    for (; end > start; end--) {
                        const candidate = (start ? '##' : '') + chars.slice(start, end).join('');
                        if (Object.hasOwn(this.vocab, candidate)) {
                            found = this.vocab[candidate];
                            break;
                        }
                    }
                    if (found === undefined)
                        unknown = true;
                    else {
                        pieces.push(found);
                        start = end;
                    }
                }
                ids.push(...(unknown ? [this.vocab['[UNK]']] : pieces));
            }
        }
        return ids;
    }
    count(text) { return this.encode(text).length; }
}
