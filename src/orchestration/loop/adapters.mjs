import { EventEmitter } from 'node:events';

export const SHARD_RESOLVERS = Object.freeze({
  events: {
    specs: ['../../events/index.mjs'],
    exports: ['EventBus', 'EmissionCore'],
  },
  contract: {
    specs: ['../../contract/index.mjs'],
    exports: ['TranscriptWriter', 'finalizeRunArtifacts'],
  },
  sandbox: {
    specs: ['../../sandbox/sandbox-manager.mjs', '../../factory/sandbox-execution.mjs'],
    exports: ['runSandboxCommand', 'SessionSandboxManager'],
  },
  tui: {
    specs: ['../../tui/index.mjs'],
    exports: ['renderPlainStream', 'createInteractiveApp'],
  },
});

export async function resolveShardModule({ shard, wantedExports = null, importFn = null } = {}) {
  const entry = SHARD_RESOLVERS[shard];
  if (!entry) return null;
  const exportsToFind = wantedExports ?? entry.exports;
  const loader = importFn ?? ((spec) => import(spec));
  for (const spec of entry.specs) {
    try {
      const module = await loader(spec);
      const missing = exportsToFind.filter(name => typeof module[name] !== 'function');
      if (!missing.length) return { module, spec };
    } catch {
    }
  }
  return null;
}

export function createEventHub({ logger = null } = {}) {
  const emitter = new EventEmitter();
  const consumers = new Set();

  function emit(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new Error('event must be a plain object');
    }
    if (event.kind !== undefined && typeof event.kind !== 'string') {
      throw new Error('event kind must be a string when present');
    }
    if (typeof event.ts !== 'string') event.ts = new Date().toISOString();
    for (const consumer of consumers) {
      try { consumer(event); } catch (error) {
        if (logger?.warn) logger.warn(`event consumer failed for ${event.kind ?? 'kindless'}: ${error.message}`);
      }
    }
    emitter.emit('event', event);
  }

  function subscribe(consumer) {
    consumers.add(consumer);
    return () => consumers.delete(consumer);
  }

  function on(listener) {
    emitter.on('event', listener);
    return () => emitter.removeListener('event', listener);
  }

  return { emit, subscribe, on };
}