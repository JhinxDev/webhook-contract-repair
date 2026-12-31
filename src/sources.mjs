/**
 * One entry per sender. To connect a real provider, add an entry here: its
 * signature scheme, where its event id lives, and where the order sits.
 */
import { createHash } from 'node:crypto';
import { isId } from './map-order.mjs';

export const SOURCES = Object.freeze({
  shop: { label: 'Shop API', scheme: 'hmac', read: body => ({ eventId: body.event_id, order: body.order }) },
  stripe: { label: 'Stripe style', scheme: 'stripe', read: body => ({ eventId: body.id, order: body.data?.object }) },
  // GitHub's delivery id travels in a header the signature does not cover, so
  // the key is derived from the signed bytes instead.
  github: { label: 'GitHub style', scheme: 'github', keyFromBytes: true, read: body => ({ order: body.order }) }
});

const sha256 = value => createHash('sha256').update(value).digest('hex');

/** JSON with sorted keys, so the same order in another field order compares equal. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** True when a parsed payload nests deeper than `limit`. Iterative on purpose. */
export function tooDeep(value, limit = 32) {
  const stack = [[value, 1]];
  while (stack.length) {
    const [node, depth] = stack.pop();
    if (node === null || typeof node !== 'object') continue;
    if (depth > limit) return true;
    for (const child of Object.values(node)) stack.push([child, depth + 1]);
  }
  return false;
}

/**
 * Identify one authentic delivery.
 * `eventKey` deduplicates, `fingerprint` detects the same key with different
 * content, and `envelope` is what the mapping reads.
 */
export function identify(sourceId, body, rawBody) {
  const source = SOURCES[sourceId];
  const { eventId, order } = source.read(body);
  // A missing or unusable id still gets a key: an authentic order is never dropped.
  const eventKey = !source.keyFromBytes && isId(eventId) ? eventId : `sha_${sha256(rawBody).slice(0, 32)}`;
  return {
    eventKey,
    // Delivery metadata (attempt counters, send times) is outside the order.
    fingerprint: sha256(canonical(order === undefined ? body : order)),
    orderRef: isId(order?.id) ? order.id : null,
    envelope: { body: { event_id: source.keyFromBytes ? eventKey : eventId, order } }
  };
}
