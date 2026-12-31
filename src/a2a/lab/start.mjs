/**
 * Managed consumer session composition.
 *
 * This module deliberately does **not** call `resolveTransport`.  The single
 * production selection boundary is `terminal/main.mjs` (see
 * `startManagedInboxConsumer`), which hands the already-resolved adapter in here.
 * Keeping selection out of composition is what makes "exactly one wiring seam"
 * checkable: a `grep` for `resolveTransport(` over production sources returns
 * exactly one call site, in the entry point that every bin alias reaches.
 *
 * Division of responsibility:
 *
 *   main.mjs            selection (local | managed+http | managed+nats) + exit codes
 *   lab/start.mjs       assembly: broker settings, Control Plane ports, session ids
 *   lab/consumer.mjs    ordering machine (pull → claim → execute → result → ack)
 *   lab/contract.mjs    frozen DTO mirrors and request shapes
 *   lab/client.mjs      broker lifecycle, lazy module load, subscription guard
 *   nats-transport.mjs  JetStream primitives (durable bind, bounded fetch, settle)
 */

import { createHash, randomUUID } from 'node:crypto';
import { CONSUMER_DISPATCH, STREAM_WORKBENCH } from './contract.mjs';

/**
 * Derive a stable per-session consumer identity.
 *
 * Stability matters: a reattach of the SAME session must reuse the same guard
 * slot (so it is refused as a duplicate) while a new process gets a new session
 * id.  `processInstanceId` is quoted verbatim in the ExecutorBinding, so it must
 * be per-process, not per-dispatch.
 */
export function sessionIdentity({ tenantKey, workbenchKey, processInstanceId = randomUUID(), nonce } = {}) {
  if (typeof tenantKey !== 'string' || !tenantKey) throw new TypeError('sessionIdentity requires tenantKey');
  if (typeof workbenchKey !== 'string' || !workbenchKey) throw new TypeError('sessionIdentity requires workbenchKey');
  if (typeof processInstanceId !== 'string' || !processInstanceId) {
    throw new TypeError('sessionIdentity requires processInstanceId');
  }
  const sessionId = createHash('sha256')
    .update(`bahulam-consumer:${tenantKey}:${workbenchKey}:${processInstanceId}`)
    .update(nonce ? `:${nonce}` : '')
    .digest('hex')
    .slice(0, 32);
  return Object.freeze({ tenantKey, workbenchKey, processInstanceId, sessionId });
}

/**
 * Start a Managed durable consumer session against a resolved transport adapter.
 *
 * @param {{
 *   adapter: object,                       // the module returned by resolveTransport
 *   controlPlane: {claimDispatchScoped: Function, submitFencedResult: Function},
 *   tenantKey: string,
 *   workbenchKey: string,
 *   servers: string|string[],
 *   tls?: {caFile?: string, certFile?: string, keyFile?: string},
 *   execute?: Function,
 *   onEvent?: Function,
 *   loader?: Function,
 *   connector?: Function,
 *   maxMessages?: number,
 *   signal?: AbortSignal,
 * }} config
 * @returns {Promise<{
 *   identity: object, client: object, session: object, durableName: string,
 *   run: (options?: object) => Promise<object[]>, close: () => Promise<void>,
 * }>}
 */
export async function startManagedConsumerSession({
  adapter,
  controlPlane,
  tenantKey,
  workbenchKey,
  servers,
  tls,
  execute,
  onEvent,
  loader,
  connector,
  maxMessages = 1,
  signal,
}) {
  if (!adapter || typeof adapter.createBrokerClient !== 'function' || typeof adapter.createManagedNatsConsumer !== 'function') {
    const error = new Error('Managed consumer requires the resolved NATS transport adapter');
    error.code = 'transport_adapter_missing';
    error.permanent = true;
    throw error;
  }
  for (const method of ['claimDispatchScoped', 'submitFencedResult']) {
    if (typeof controlPlane?.[method] !== 'function') {
      const error = new Error(`Managed consumer requires Control Plane port ${method}`);
      error.code = 'consumer_ports_missing';
      error.permanent = true;
      throw error;
    }
  }

  const identity = sessionIdentity({ tenantKey, workbenchKey });
  const settings = adapter.connectionOptions
    ? adapter.connectionOptions({ servers, tls, name: `bahulam-managed-${identity.sessionId.slice(0, 12)}` })
    : { servers };

  const client = adapter.createBrokerClient({ settings, loader, connector });
  const session = await adapter.createManagedNatsConsumer({
    client,
    tenantKey,
    workbenchKey,
    sessionId: identity.sessionId,
    processInstanceId: identity.processInstanceId,
    ports: {
      claim: (dispatch) =>
        controlPlane.claimDispatchScoped({
          dispatch: dispatch.identity,
          tenantKey,
          processInstanceId: identity.processInstanceId,
          instruction: dispatch.instruction,
        }),
      submitResult: (request) => controlPlane.submitFencedResult(request),
      ...(execute ? { execute } : {}),
    },
    onEvent,
    fetchOptions: { max_messages: 1 },
  });

  return Object.freeze({
    identity,
    client,
    session,
    durableName: CONSUMER_DISPATCH,
    stream: STREAM_WORKBENCH,
    run: ({ max = maxMessages } = {}) => session.run({ maxMessages: max }),
    close: async () => {
      session.consumer.stop();
      await client.close();
    },
    signal,
  });
}
