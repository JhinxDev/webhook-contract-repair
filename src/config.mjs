/**
 * Configuration comes from the environment only, and is validated at startup.
 * A source without a secret stays closed: nothing unsigned is ever accepted.
 */
import { SOURCES } from './sources.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
export const DEFAULT_DB = 'data/webhooks.sqlite';

/** The only address the receiver ever calls. Set by the operator, never by a request. */
export function checkDestinationUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('DESTINATION_URL is not a valid URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error('DESTINATION_URL must use https (plain http is allowed for loopback only)');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('DESTINATION_URL must not carry credentials, a query or a fragment; use DESTINATION_TOKEN');
  }
  return url.href;
}

export function loadConfig(env = process.env) {
  const number = (name, fallback, min, max) => {
    const raw = env[name];
    if (raw === undefined || raw === '') return fallback;
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };

  const secrets = {};
  for (const id of Object.keys(SOURCES)) {
    const names = [`WEBHOOK_SECRET_${id.toUpperCase()}`, `WEBHOOK_SECRET_${id.toUpperCase()}_PREVIOUS`];
    secrets[id] = names.filter(name => env[name]).map(name => {
      if (env[name].length < 16) throw new Error(`${name} must be at least 16 characters`);
      return env[name];
    });
  }

  const timeoutMs = number('DESTINATION_TIMEOUT_MS', 5000, 100, 60_000);
  const leaseMs = number('WORKER_LEASE_MS', Math.max(timeoutMs * 3, 10_000), 500, 600_000);
  if (leaseMs <= timeoutMs) throw new Error('WORKER_LEASE_MS must be longer than DESTINATION_TIMEOUT_MS');

  // fetch trims header values, so trim here, once: what is sent is then exactly what gets redacted.
  const token = env.DESTINATION_TOKEN?.trim() || null;
  if (token && !/^[\x21-\x7e]+$/.test(token)) throw new Error('DESTINATION_TOKEN must be printable ASCII without spaces');

  return {
    host: env.HOST || '127.0.0.1',
    port: number('PORT', 4180, 0, 65_535),
    adminPort: number('ADMIN_PORT', 4181, 0, 65_535),
    dbPath: env.WEBHOOK_DB || DEFAULT_DB,
    secrets,
    toleranceSeconds: number('WEBHOOK_TOLERANCE_SECONDS', 300, 1, 86_400),
    destination: {
      url: env.DESTINATION_URL ? checkDestinationUrl(env.DESTINATION_URL) : null,
      token,
      timeoutMs
    },
    retry: {
      maxAttempts: number('RETRY_MAX_ATTEMPTS', 8, 1, 50),
      baseMs: number('RETRY_BASE_MS', 5000, 10, 3_600_000),
      maxMs: number('RETRY_MAX_MS', 3_600_000, 10, 86_400_000),
      jitter: 0.2
    },
    worker: {
      concurrency: number('WORKER_CONCURRENCY', 4, 1, 32),
      pollMs: number('WORKER_POLL_MS', 500, 20, 60_000),
      leaseMs
    }
  };
}
