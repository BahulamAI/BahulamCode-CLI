/**
 * Typed event bus — the single in-process fan-out point for the cli emission
 * core. Providers emit; subscribers (TUI views, plain-mode renderer,
 * transcript recorder, contract writer) subscribe. Zero external deps.
 *
 * Topics:
 *  - 'record'               — every emitted record (A-K + USER), payload {record}
 *  - 'record.<KIND>'        — per-record-name topics
 *  - 'tool-call.started'    — GAP-03 (F-pre) event payload
 *  - 'tool-call.output_chunk' — GAP-06 passthrough {ts, call_id, stream, chunk}
 *  - 'dep.install_output_chunk' — GAP-07 install chunk {ts, call_id, chunk}
 *  - 'error'                — listener errors (never throw into emitters)
 */

export class EventBus {
  #listeners = new Map();
  #errorListenerCount = 0;

  on(topic, listener) {
    if (typeof listener !== 'function') {
      throw new TypeError('EventBus.on requires a function listener');
    }
    if (topic === 'error') this.#errorListenerCount += 1;
    if (!this.#listeners.has(topic)) this.#listeners.set(topic, new Set());
    this.#listeners.get(topic).add(listener);
    return this;
  }

  off(topic, listener) {
    const set = this.#listeners.get(topic);
    if (set) {
      set.delete(listener);
      if (set.size === 0) this.#listeners.delete(topic);
    }
    if (topic === 'error' && listener) this.#errorListenerCount = Math.max(0, this.#errorListenerCount - 1);
    return this;
  }

  removeAllListeners(topic) {
    if (topic === undefined) {
      this.#listeners.clear();
      this.#errorListenerCount = 0;
    } else if (topic === 'error') {
      this.#listeners.delete(topic);
      this.#errorListenerCount = 0;
    } else {
      this.#listeners.delete(topic);
    }
    return this;
  }

  listenerCount(topic) {
    const set = this.#listeners.get(topic);
    return set ? set.size : 0;
  }

  emit(topic, payload) {
    const set = this.#listeners.get(topic);
    if (!set) return false;
    const frozen = Object.freeze(Object.assign({}, payload));
    for (const listener of Array.from(set)) {
      try {
        listener(frozen);
      } catch (err) {
        this.#emitError(err, listener);
      }
    }
    return true;
  }

  #emitError(err, listener) {
    if (this.#errorListenerCount === 0) return;
    const set = this.#listeners.get('error');
    if (!set) return;
    try {
      for (const handler of Array.from(set)) handler(err, { listener });
    } catch {
      // swallow: emit paths must never throw
    }
  }
}