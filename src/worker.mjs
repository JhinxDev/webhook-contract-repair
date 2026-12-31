/**
 * The delivery loop: claim, map, send, record. Mapping happens here rather than
 * at receipt, so a mapping fix applies to every event already stored.
 */
import { mapOrder } from './map-order.mjs';
import { identify } from './sources.mjs';
import { send } from './send.mjs';

export const defaultMapping = () => ({ version: 'current', map: mapOrder });

/** Exponential backoff with jitter, capped. `attempt` starts at 1. */
export function backoffMs(attempt, { baseMs, maxMs, jitter }, random = Math.random) {
  const exponential = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.round(Math.min(maxMs, exponential * (1 + jitter * (random() * 2 - 1))));
}

export function createWorker({ store, config, resolveMapping = defaultMapping, clock = Date.now, random = Math.random,
  onError = error => console.error('worker:', error.message) }) {
  const { destination, retry, worker: { concurrency, pollMs, leaseMs } } = config;
  const inflight = new Set();
  let timer = null;

  async function deliver(job) {
    let mapping;
    let requestBody;
    try {
      const { envelope } = identify(job.source, JSON.parse(job.body.toString('utf8')), job.body);
      mapping = resolveMapping(job.source);
      requestBody = JSON.stringify(mapping.map(envelope));
      if (requestBody === undefined) throw new Error('MAPPING_RETURNED_NOTHING');
    } catch (error) {
      const invalid = Array.isArray(error.problems);
      const detail = invalid ? error.problems.map(problem => problem.message).join('. ') : 'The mapping code threw an error.';
      const code = invalid ? 'INVALID_PAYLOAD' : 'MAPPING_ERROR';
      store.finish(job, { outcome: 'dead', mapping: mapping?.version, errorCode: code, errorDetail: detail, reasonCode: code, reasonDetail: detail });
      return;
    }

    store.recordRequest(job.attemptId, { mapping: mapping.version, requestBody });
    const result = await send({
      url: destination.url,
      token: destination.token,
      timeoutMs: destination.timeoutMs,
      body: requestBody,
      // Stable across retries, restarts and replays: the destination's dedupe key.
      headers: { 'idempotency-key': `${job.source}:${job.eventKey}`, 'x-delivery-attempt': String(job.number) }
    });

    const record = { statusCode: result.statusCode, excerpt: result.excerpt, errorCode: result.errorCode, errorDetail: result.detail };
    if (result.kind === 'ok') {
      store.finish(job, { ...record, outcome: 'delivered' });
    } else if (result.kind === 'reject') {
      store.finish(job, { ...record, outcome: 'dead', reasonCode: 'DESTINATION_REJECTED', reasonDetail: result.detail });
    } else if (job.attempt >= retry.maxAttempts) {
      store.finish(job, { ...record, outcome: 'dead', reasonCode: 'DESTINATION_UNAVAILABLE',
        reasonDetail: `${result.detail}. Gave up after ${job.attempt} attempts.` });
    } else {
      const wait = Math.max(backoffMs(job.attempt, retry, random), Math.min(result.retryAfterMs ?? 0, retry.maxMs));
      store.finish(job, { ...record, outcome: 'retry', nextAttemptAt: clock() + wait,
        reasonCode: 'DESTINATION_UNAVAILABLE', reasonDetail: result.detail });
    }
  }

  function fill() {
    while (timer && inflight.size < concurrency) {
      const job = store.claim({ leaseMs });
      if (!job) return;
      // If recording the result fails, the lease expires and the event is sent again.
      const task = deliver(job).catch(onError).finally(() => {
        inflight.delete(task);
        tick();
      });
      inflight.add(task);
    }
  }

  function tick() {
    if (!timer) return;
    try {
      store.recover(retry);
      fill();
    } catch (error) {
      onError(error);
    }
  }

  return {
    start() {
      if (timer) return;
      timer = setInterval(tick, pollMs);
      tick();
    },
    wake() { setImmediate(tick); },
    async stop() {
      clearInterval(timer);
      timer = null;
      await Promise.allSettled([...inflight]);
    },
    /** Deliver everything due right now, one at a time. For tests and scripts. */
    async drain() {
      store.recover(retry);
      let delivered = 0;
      for (let job = store.claim({ leaseMs }); job; job = store.claim({ leaseMs })) {
        await deliver(job);
        delivered += 1;
      }
      return delivered;
    }
  };
}
