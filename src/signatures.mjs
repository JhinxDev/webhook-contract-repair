/**
 * HMAC-SHA256 webhook signatures over the exact bytes received.
 *
 * hmac    x-webhook-timestamp + x-webhook-signature: v1=<hex of "timestamp.body">
 * stripe  stripe-signature: t=<timestamp>,v1=<hex of "timestamp.body">
 * github  x-hub-signature-256: sha256=<hex of body>   (no timestamp)
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

const HEX = /^[0-9a-f]{64}$/i;
const TIMESTAMP = /^\d{1,12}$/;
const digest = (secret, prefix, rawBody) => createHmac('sha256', secret).update(prefix).update(rawBody).digest();

/** Build the headers a sender would attach. Used by the simulator, tests and you. */
export function signPayload({ scheme, secret, rawBody, timestamp = Math.floor(Date.now() / 1000) }) {
  const timed = () => digest(secret, `${timestamp}.`, rawBody).toString('hex');
  if (scheme === 'hmac') return { 'x-webhook-timestamp': String(timestamp), 'x-webhook-signature': `v1=${timed()}` };
  if (scheme === 'stripe') return { 'stripe-signature': `t=${timestamp},v1=${timed()}` };
  if (scheme === 'github') return { 'x-hub-signature-256': `sha256=${digest(secret, '', rawBody).toString('hex')}` };
  throw new Error('UNKNOWN_SCHEME');
}

function readHeader(headers, name) {
  const value = headers[name];
  return typeof value === 'string' && value.length > 0 && value.length <= 1024 ? value : null;
}

/** Pull the timestamp and candidate signatures out of the headers. */
function parse(scheme, headers) {
  if (scheme === 'github') {
    const header = readHeader(headers, 'x-hub-signature-256');
    if (header === null) return { code: 'MISSING_SIGNATURE' };
    return header.startsWith('sha256=') ? { timestamp: null, candidates: [header.slice(7)] } : { code: 'MALFORMED_SIGNATURE' };
  }

  const header = readHeader(headers, scheme === 'stripe' ? 'stripe-signature' : 'x-webhook-signature');
  if (header === null) return { code: 'MISSING_SIGNATURE' };
  const pairs = header.split(',').map(part => part.trim().split('='));
  const values = key => pairs.filter(pair => pair[0] === key).map(pair => pair[1]);
  const timestamps = scheme === 'stripe' ? values('t') : [readHeader(headers, 'x-webhook-timestamp')];
  if (timestamps.length !== 1 || !TIMESTAMP.test(timestamps[0] ?? '')) return { code: 'MALFORMED_SIGNATURE' };
  return { timestamp: timestamps[0], candidates: values('v1') };
}

/**
 * Verify a delivery. `secrets` may hold the current and previous secret while
 * one is being rotated. The age check runs after the signature check, so
 * TIMESTAMP_OUT_OF_TOLERANCE always means "authentic but too old or too new".
 * @returns {{ ok: true } | { ok: false, code: string }}
 */
export function verifySignature({ scheme, headers, rawBody, secrets, toleranceSeconds = 300, now = Date.now() }) {
  if (!['hmac', 'stripe', 'github'].includes(scheme)) throw new Error('UNKNOWN_SCHEME');
  const parsed = parse(scheme, headers);
  if (parsed.code) return { ok: false, code: parsed.code };
  const { timestamp, candidates } = parsed;
  if (candidates.length < 1 || candidates.length > 5 || !candidates.every(value => HEX.test(value ?? ''))) {
    return { ok: false, code: 'MALFORMED_SIGNATURE' };
  }

  let matched = false;
  for (const secret of secrets) {
    if (!secret) continue;
    const expected = digest(secret, timestamp === null ? '' : `${timestamp}.`, rawBody);
    // Compare every candidate in constant time; no early exit.
    for (const candidate of candidates) matched = timingSafeEqual(expected, Buffer.from(candidate, 'hex')) || matched;
  }
  if (!matched) return { ok: false, code: 'SIGNATURE_MISMATCH' };

  if (timestamp !== null && Math.abs(Math.floor(now / 1000) - Number(timestamp)) > toleranceSeconds) {
    return { ok: false, code: 'TIMESTAMP_OUT_OF_TOLERANCE' };
  }
  return { ok: true };
}
