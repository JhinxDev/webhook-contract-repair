/**
 * Plays the part of the senders: builds synthetic orders, signs them and posts
 * them to the receiver, including the kinds that should be refused.
 */
import { signPayload } from '../src/signatures.mjs';
import { SOURCES } from '../src/sources.mjs';

const NAMES = ['lea', 'sam', 'noor', 'max', 'ines'];
const PRODUCTS = [
  ['Ceramic mug', '18.00'],
  ['Poster A2', '24.50'],
  ['Sticker pack', '6.75'],
  ['Tote bag', '22.00'],
  ['Notebook', '12.95']
];

/**
 * @param {{ url: string, secrets: Record<string, string>, nextNumber: () => number }} options
 */
export function createSimulator({ url, secrets, nextNumber }) {
  let last = null;

  function payload(source, overrides = {}) {
    const number = nextNumber();
    const [item, price] = PRODUCTS[number % PRODUCTS.length];
    const order = { id: `order_${number}`, quantity: (number % 3) + 1, unit_price: price, currency: 'CAD', item };
    const email = `${NAMES[number % NAMES.length]}@example.invalid`;
    if (source === 'shop') {
      return {
        event_id: `evt_${number}`,
        order: { ...order, quantity: String(order.quantity), internal_note: 'private', ...overrides },
        customer: { email }
      };
    }
    if (source === 'stripe') {
      return { id: `evt_st_${number}`, type: 'order.paid', created: Math.floor(Date.now() / 1000), data: { object: { ...order, ...overrides } } };
    }
    return { action: 'order_created', sent_at: new Date().toISOString(), order: { ...order, ...overrides }, sender: { login: 'demo-shop' } };
  }

  /** Sign `signedBody`, post `rawBody`. They differ only when simulating tampering. */
  async function deliver(source, rawBody, { signedBody = rawBody, ageSeconds = 0 } = {}) {
    const headers = signPayload({
      scheme: SOURCES[source].scheme,
      secret: secrets[source],
      rawBody: signedBody,
      timestamp: Math.floor(Date.now() / 1000) - ageSeconds
    });
    const response = await fetch(`${url}/hooks/${source}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: rawBody,
      signal: AbortSignal.timeout(5000)
    });
    return { status: response.status, body: await response.json(), source, rawBody };
  }

  const send = async (source, overrides) => {
    const result = await deliver(source, JSON.stringify(payload(source, overrides)));
    if (result.status === 202) last = result;
    return result;
  };

  return {
    good: (source = 'shop') => send(source),
    wrongShape: () => send('stripe', { quantity: 'two', unit_price: 19.5 }),
    /** The sender retrying something already accepted. */
    async duplicate(previous = last) {
      const original = previous ?? await send('stripe');
      return deliver(original.source, original.rawBody);
    },
    /** The same event id with a different order inside. */
    async conflict(previous = last) {
      const original = previous ?? await send('stripe');
      const body = JSON.parse(original.rawBody);
      (body.data?.object ?? body.order).quantity = 99;
      return deliver(original.source, JSON.stringify(body));
    },
    /** The price changed after signing. */
    async tampered() {
      const body = payload('stripe');
      const signedBody = JSON.stringify(body);
      body.data.object.unit_price = '0.01';
      return deliver('stripe', JSON.stringify(body), { signedBody });
    },
    /** A genuine request captured and played back an hour later. */
    stale: () => deliver('shop', JSON.stringify(payload('shop')), { ageSeconds: 3600 })
  };
}
