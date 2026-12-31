import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startReceiver } from '../src/app.mjs';
import { loadConfig } from '../src/config.mjs';
import { signPayload } from '../src/signatures.mjs';
import { SOURCES } from '../src/sources.mjs';
import { Store } from '../src/store.mjs';
import { createWorker } from '../src/worker.mjs';
import { startDestination } from '../fixtures/destination.mjs';

/** Made fresh for each run, so the repository holds no credential, not even a fake one. */
export const randomHex = () => randomBytes(24).toString('hex');

export const SECRETS = { shop: randomHex(), stripe: randomHex(), github: randomHex() };

const stacks = new WeakMap();

/**
 * Clean up in reverse order of creation: processes and databases close before
 * their folder goes. (node:test runs its own after hooks first in, first out.)
 */
export function defer(t, cleanup) {
  let stack = stacks.get(t);
  if (!stack) {
    stacks.set(t, stack = []);
    t.after(async () => {
      for (const step of stack.reverse()) await step();
    });
  }
  stack.push(cleanup);
}

export function tempDb(t) {
  const dir = mkdtempSync(join(tmpdir(), 'webhook-test-'));
  defer(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return join(dir, 'webhooks.sqlite');
}

export const envFor = (dbPath, destinationUrl, extra = {}) => ({
  WEBHOOK_DB: dbPath,
  DESTINATION_URL: destinationUrl,
  PORT: '0',
  ADMIN_PORT: '0',
  WEBHOOK_SECRET_SHOP: SECRETS.shop,
  WEBHOOK_SECRET_STRIPE: SECRETS.stripe,
  WEBHOOK_SECRET_GITHUB: SECRETS.github,
  ...extra
});

export const order = (number = 1, overrides = {}) => ({
  event_id: `evt_${number}`,
  order: { id: `order_${number}`, quantity: '2', unit_price: '19.95', currency: 'CAD', ...overrides },
  customer: { email: 'synthetic@example.invalid' }
});

/** A receiver on a free port with a fake destination, closed after the test. */
export async function setup(t, { env = {}, destinationMode, mapping } = {}) {
  const dbPath = tempDb(t);
  const destination = await startDestination({ mode: destinationMode });
  defer(t, () => destination.close());
  const config = loadConfig(envFor(dbPath, destination.endpoint, env));
  const receiver = await startReceiver({ config, mapping });
  defer(t, () => receiver.close());
  return { receiver, destination, dbPath, config, store: receiver.store };
}

/** Post a signed delivery. `signedBody` differs from the body to simulate tampering. */
export async function post(url, source, payload, { secret = SECRETS[source], timestamp, signedBody, headers = {} } = {}) {
  const rawBody = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const signature = signPayload({ scheme: SOURCES[source].scheme, secret, rawBody: signedBody ?? rawBody, timestamp });
  const response = await fetch(`${url}/hooks/${source}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...signature, ...headers },
    body: rawBody
  });
  return { status: response.status, body: await response.json() };
}

export async function until(check, what = 'condition', timeoutMs = 15_000) {
  for (const deadline = Date.now() + timeoutMs; Date.now() < deadline;) {
    const value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/**
 * A store and worker on a manual clock, so backoff is tested without sleeping.
 */
export async function queue(t, { destinationMode, maxAttempts = 4, random = () => 0.5, mapping } = {}) {
  const dbPath = tempDb(t);
  const destination = await startDestination({ mode: destinationMode });
  defer(t, () => destination.close());
  const clock = { now: Date.parse('2026-01-01T00:00:00Z') };
  const store = new Store(dbPath, { clock: () => clock.now });
  defer(t, () => store.close());
  const config = loadConfig(envFor(dbPath, destination.endpoint, {
    RETRY_BASE_MS: '1000', RETRY_MAX_MS: '60000', RETRY_MAX_ATTEMPTS: String(maxAttempts),
    // Short only when a test wants a timeout: a slow CI runner can take longer than that to answer at all.
    DESTINATION_TIMEOUT_MS: destinationMode === 'timeout' ? '500' : '10000', WORKER_LEASE_MS: '30000'
  }));
  const worker = createWorker({ store, config, clock: () => clock.now, random, resolveMapping: mapping });
  const add = (number = 1, overrides) => {
    const payload = order(number, overrides);
    return store.ingest({
      source: 'shop', eventKey: payload.event_id, fingerprint: JSON.stringify(payload.order), orderRef: payload.order.id,
      rawBody: Buffer.from(JSON.stringify(payload))
    });
  };
  const event = id => store.get(id).event;
  return { store, worker, destination, clock, add, event, dbPath, config };
}
