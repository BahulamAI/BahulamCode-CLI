import { observe } from './telemetry.mjs';
/**
 * Managed broker connection lifecycle.
 *
 * The single rule this module exists to preserve (Wave 1 finding F-7 / AC-19):
 * **the `nats` package is only ever reached through a dynamic import at connect
 * time.**  Nothing here is imported at module scope, so importing this file —
 * or `transport-select.mjs`, which resolves it — never loads a broker library.
 * Local and HTTP-only runs therefore keep a broker-library import count of zero.
 *
 * A second rule: this module owns transport mechanics only.  It has no policy,
 * no claim logic and no result contract.  The loop that decides *when* to ack
 * lives in `consumer.mjs`, so ordering can be tested without a socket.
 *
 * Injectability: `connect()` accepts a `loader` (overriding the dynamic import)
 * and a `connector` (overriding `nats.connect`).  The B4 suite and the Node unit
 * tests use that to exercise the real lifecycle against a stub broker with no
 * network and no Docker.  Production passes nothing.
 */

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';

/** Typed failure for "the Managed NATS dependency is not installed". */
export class NatsUnavailableError extends Error {
  constructor(cause) {
    super('nats client module is not installed');
    this.name = 'NatsUnavailableError';
    this.code = 'nats_unavailable';
    this.permanent = true;
    this.cause = cause;
  }
}

/**
 * Typed failure for a broker that is configured but unreachable.  Deliberately
 * *not* `ambiguous`: `isFallbackEligible` must not treat an unreachable broker as
 * permission to fall back to direct execution (AC-09 / F-5).
 */
export class BrokerUnavailableError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'BrokerUnavailableError';
    this.code = code;
    this.permanent = false;
    this.cause = cause;
  }
}

function isModuleMissing(error) {
  return (
    error &&
    (error.code === 'ERR_MODULE_NOT_FOUND' ||
      error.code === 'MODULE_NOT_FOUND' ||
      /Cannot find (module|package)/i.test(error.message ?? ''))
  );
}

/**
 * The ONE lazy import of the broker library in the CLI (F-7).
 *
 * @param {() => Promise<object>} [loader] injection seam for tests
 * @returns {Promise<object>} the `nats` module namespace
 * @throws {NatsUnavailableError} when the module is absent
 */
export async function loadNatsModule(loader) {
  const load = loader ?? (() => import('nats'));
  try {
    const module = await load();
    if (!loader) observe({ kind: 'broker_load' });
    return module;
  } catch (error) {
    if (isModuleMissing(error)) throw new NatsUnavailableError(error);
    throw error;
  }
}

/**
 * Connection settings derived from explicit values, never from ambient secrets
 * reads inside this module.  The caller supplies the credential handle.
 *
 * @param {{
 *   servers: string|string[],
 *   name?: string,
 *   tls?: {caFile?: string, certFile?: string, keyFile?: string, rejectUnauthorized?: boolean},
 *   auth?: {token?: string, user?: string, pass?: string, credsFile?: string, nkey?: string},
 *   timeoutMs?: number,
 *   maxReconnectAttempts?: number,
 * }} options
 */
export function connectionOptions({
  servers,
  name,
  tls,
  auth = {},
  timeoutMs = 5_000,
  maxReconnectAttempts = 3,
} = {}) {
  const list = Array.isArray(servers) ? servers : [servers];
  const healthy = list.filter((entry) => typeof entry === 'string' && /^(nats|tls):\/\//.test(entry));
  if (healthy.length !== list.length || healthy.length === 0) {
    throw new BrokerUnavailableError(
      'nats_endpoint_invalid',
      'Managed NATS requires explicit nats:// or tls:// endpoints',
    );
  }
  /** @type {Record<string, unknown>} */
  const options = {
    servers: healthy,
    name: name ?? 'bahulam-managed-consumer',
    timeout: timeoutMs,
    reconnect: maxReconnectAttempts !== 0,
    maxReconnectAttempts,
    // A consumer that never gives up can pin a process forever; a bounded number
    // of attempts turns broker loss into a typed, visible failure.
    noEcho: true,
  };
  if (tls && (tls.caFile || tls.certFile || tls.keyFile)) {
    const tlsOptions = {};
    if (tls.caFile) tlsOptions.ca_file = tls.caFile;
    if (tls.certFile) tlsOptions.cert_file = tls.certFile;
    if (tls.keyFile) tlsOptions.key_file = tls.keyFile;
    if (tls.rejectUnauthorized === false) tlsOptions.reject_unauthorized = false;
    options.tls = tlsOptions;
  }
  if (auth.token) options.token = auth.token;
  if (auth.user) options.user = auth.user;
  if (auth.pass) options.pass = auth.pass;
  if (auth.credsFile) options.creds = readHandle(auth.credsFile);
  if (auth.nkey) options.nkey = readHandle(auth.nkey);
  return options;
}

/**
 * Credential *handles* are file paths; the value is read here and never logged,
 * returned or attached to an error message.
 */
function readHandle(filePath) {
  if (typeof filePath !== 'string' || !filePath) {
    throw new BrokerUnavailableError('nats_credential_invalid', 'credential handle must be a file path');
  }
  return filePath;
}

/**
 * Owns exactly one broker connection for one consumer session.
 *
 * `connect()` is idempotent: a second call on the same client returns the same
 * connection.  That is half of the duplicate-subscription guard (F-6); the other
 * half lives in `consumer.mjs`, which binds a single durable consumer name.
 */
export class ManagedBrokerClient extends EventEmitter {
  /**
   * @param {{
   *   settings: Record<string, unknown>,
   *   loader?: () => Promise<object>,
   *   connector?: (module: object, options: Record<string, unknown>) => Promise<object>,
   * }} config
   */
  constructor({ settings, loader, connector }) {
    super();
    this.settings = settings ?? {};
    this._loader = loader;
    this._connector = connector;
    this._module = null;
    this._connection = null;
    this._connecting = null;
    /** Set to true only when the connection was actually established. */
    this.connected = false;
    /** Number of times the broker library was actually loaded (test-visible). */
    this.loadCount = 0;
  }

  /** The `nats` module, lazily loaded at most once per client. */
  async module() {
    if (this._module) return this._module;
    this._module = await loadNatsModule(this._loader);
    this.loadCount += 1;
    return this._module;
  }

  /**
   * Establish (or reuse) the connection.
   * @returns {Promise<object>} the `NatsConnection`
   */
  async connect() {
    if (this._connection) return this._connection;
    if (this._connecting) return this._connecting;
    this._connecting = (async () => {
      const module = await this.module();
      const connector =
        this._connector ??
        (async (brokerModule, options) => {
          const connectOptions = { ...options };
          if (options?.tls && typeof options.tls === 'object') {
            const tls = { ...options.tls };
            if (tls.ca_file) { tls.ca = readFileSync(tls.ca_file); delete tls.ca_file; }
            if (tls.cert_file) { tls.cert = readFileSync(tls.cert_file); delete tls.cert_file; }
            if (tls.key_file) { tls.key = readFileSync(tls.key_file); delete tls.key_file; }
            if (tls.reject_unauthorized === false) {
              tls.rejectUnauthorized = false;
              delete tls.reject_unauthorized;
            }
            connectOptions.tls = tls;
          }
          return brokerModule.connect(connectOptions);
        });
      let connection;
      try {
        connection = await connector(module, this.settings);
      } catch (error) {
        if (error instanceof NatsUnavailableError) throw error;
        throw new BrokerUnavailableError(
          'nats_connect_failed',
          `Managed NATS connection failed: ${error?.message ?? 'unknown error'}`,
          error,
        );
      }
      if (!connection || typeof connection !== 'object') {
        throw new BrokerUnavailableError('nats_connect_failed', 'Managed NATS returned no connection');
      }
      this._connection = connection;
      this.connected = true;
      this.emit('connected');
      return connection;
    })();
    try {
      return await this._connecting;
    } finally {
      this._connecting = null;
    }
  }

  /** JetStream context for the live connection. */
  async jetstream() {
    const connection = await this.connect();
    const module = await this.module();
    const factory = module?.jetstream ?? ((nc) => nc.jetstream());
    return factory(connection);
  }

  /** JetStream management API (stream/consumer provisioning). */
  async jetstreamManager() {
    const connection = await this.connect();
    const module = await this.module();
    if (typeof module?.jetstreamManager === 'function') return module.jetstreamManager(connection);
    if (typeof connection?.jetstreamManager === 'function') return connection.jetstreamManager();
    throw new BrokerUnavailableError('nats_management_unavailable', 'broker client exposes no JetStream manager');
  }

  /** Close the connection once; safe to call repeatedly. */
  async close() {
    const connection = this._connection;
    this._connection = null;
    this.connected = false;
    if (!connection) return;
    try {
      if (typeof connection.drain === 'function') await connection.drain();
      else if (typeof connection.close === 'function') await connection.close();
    } catch (error) {
      this.emit('close-error', error);
    }
    this.emit('closed');
  }
}

/**
 * Factory for the broker connection client.  Production and the stub-broker
 * tests construct the client through this one seam rather than `new`-ing the
 * class directly, so the lifecycle is exercised the same way in both.
 *
 * @param {{settings?: Record<string, unknown>, loader?: Function, connector?: Function}} config
 */
export function createBrokerClient(config) {
  return new ManagedBrokerClient(config ?? {});
}

/**
 * Reattach guard: one consumer identity per session.
 *
 * A second subscription for the same `(stream, durable, session)` triple is a
 * programming error, not a retry.  The registry is module-scoped on purpose so
 * two independently constructed consumers inside one process still collide.
 */
const activeSubscriptions = new Map();

export function subscriptionKey({ stream, durable, sessionId }) {
  return `${stream}\u0000${durable}\u0000${sessionId}`;
}

/**
 * Claim the single subscription slot for this session.
 * @returns {() => void} release function
 * @throws {Error & {code: 'duplicate_subscription'}} when the slot is taken
 */
export function claimSubscription({ stream, durable, sessionId }) {
  const key = subscriptionKey({ stream, durable, sessionId });
  if (activeSubscriptions.has(key)) {
    const error = new Error(
      `durable consumer ${durable} on ${stream} is already subscribed for session ${sessionId}`,
    );
    error.code = 'duplicate_subscription';
    error.permanent = true;
    throw error;
  }
  const token = Symbol(key);
  activeSubscriptions.set(key, token);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeSubscriptions.get(key) === token) activeSubscriptions.delete(key);
  };
}

/** Test/diagnostic visibility; never used to make a delivery decision. */
export function activeSubscriptionCount() {
  return activeSubscriptions.size;
}

/** Drop every in-process subscription slot. Unit tests use this; production does not. */
export function resetSubscriptionRegistry() {
  activeSubscriptions.clear();
}
