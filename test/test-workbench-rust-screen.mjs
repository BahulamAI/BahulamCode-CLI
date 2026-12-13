import assert from 'node:assert/strict';
import { createRustWorkbenchScreen } from '../src/workbench/rust-screen.mjs';

const sent = [];
let hostOptions;
let onExit;
const screen = createRustWorkbenchScreen({
    onMessage: async text => ({ ok: true, answer: `Done: ${text}` }),
    repos: [{ root: '/tmp/repo-a', name: 'repo-a', hash: 'hash-a' }],
    workersByHash: new Map([['hash-a', { id: 'repo-hash-a' }]]),
    workersByName: new Map(),
    stdin: { isTTY: true },
    stdout: { isTTY: true },
    env: { BAHULAM_TUI: 'rust' },
    available: () => true,
    hostFactory: options => {
        hostOptions = options;
        onExit = options.onExit;
        return { send: event => { sent.push(event); }, close() { onExit({ code: 0 }); } };
    },
});

assert.equal(hostOptions.mode, 'workbench');
assert.equal(sent[0].type, 'session_started');
assert.ok(sent.some(event => event.type === 'agent_spawned' && event.data.agent_id === 'repo-hash-a'));

hostOptions.onCommand({ type: 'prompt', data: { text: '@repo-a inspect the project' } });
await new Promise(resolve => setImmediate(resolve));
assert.ok(sent.some(event => event.type === 'turn_started' && event.data.text === '@repo-a inspect the project'));
assert.ok(sent.some(event => event.type === 'message_end' && event.data.text === 'Done: @repo-a inspect the project'));
assert.ok(sent.some(event => event.type === 'turn_ended' && event.data.ok === true));

screen.close();
await screen.done;
console.log('Workbench Rust TUI adapter test passed.');
