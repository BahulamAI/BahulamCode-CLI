import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { bahulamHome } from '../core/paths.mjs';

const queues = new Map();
const abortError = () => Object.assign(new Error('Conversation wait canceled'), { name: 'AbortError' });

/** Persistence adapter for Code's provider-shaped history, not a separate agent loop. */
export async function acquireAgentConversation({ scope, agentId, cwd, conversation, signal,
    directory = path.join(bahulamHome(), 'factory', 'conversations') }) {
    const key = createHash('sha256').update(JSON.stringify([scope, agentId, cwd, conversation.sessionId])).digest('hex');
    const file = path.join(directory, `${key}.json`);
    const previous = queues.get(file) || Promise.resolve();
    let unlock;
    const held = new Promise(resolve => { unlock = resolve; });
    const tail = previous.then(() => held);
    queues.set(file, tail);
    const release = () => {
        unlock();
        void tail.then(() => { if (queues.get(file) === tail) queues.delete(file); });
    };
    let abort;
    try {
        if (signal?.aborted) throw abortError();
        await Promise.race([previous, new Promise((_, reject) => {
            abort = () => reject(abortError());
            signal?.addEventListener('abort', abort, { once: true });
        })]);
        if (signal?.aborted) throw abortError();
        let saved;
        try { saved = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const history = !conversation.reset && Array.isArray(saved?.history)
            ? saved.history : structuredClone(conversation.history || []);
        const generation = !conversation.reset && saved?.generation || randomUUID();
        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        const save = async messages => {
            const temporary = `${file}.${randomUUID()}.tmp`;
            try {
                await fs.writeFile(temporary, JSON.stringify({ generation, history: messages }), { mode: 0o600 });
                await fs.rename(temporary, file);
            } finally { await fs.rm(temporary, { force: true }); }
        };
        await save(history);
        return { history, generation, sessionId: `a2a_${key}_${generation}`, save, release };
    } catch (error) { release(); throw error; }
    finally { signal?.removeEventListener('abort', abort); }
}
