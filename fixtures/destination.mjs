/**
 * A stand-in order API for the demo and the tests. Loopback only.
 * It validates independently (intentionally not importing mapOrder) and, like a
 * well behaved destination, applies each Idempotency-Key once.
 */
import { createServer } from 'node:http';

const FIELDS = ['eventId', 'orderId', 'quantity', 'unitPriceCents', 'currency'];
const isId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const between = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const RULES = {
  eventId: isId,
  orderId: isId,
  quantity: value => between(value, 1, 1000),
  unitPriceCents: value => between(value, 0, 99_999_999),
  currency: value => value === 'CAD'
};

/** What is wrong with an order, in words. Empty when the order is acceptable. */
export function destinationProblem(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'The body must be an object.';
  const missing = FIELDS.filter(key => !Object.hasOwn(body, key));
  if (missing.length) return `Missing ${missing.join(', ')}.`;
  if (Object.keys(body).some(key => !FIELDS.includes(key))) return 'Unexpected extra fields.';
  const wrong = FIELDS.filter(key => !RULES[key](body[key]));
  return wrong.length ? `Invalid ${wrong.join(', ')}.` : '';
}

export const validDestination = body => destinationProblem(body) === '';

/**
 * Modes: 'ok', 'unavailable' (503), 'timeout' (never answers), 'redirect' (302),
 * 'hang-after-apply' (applies the next order, then never answers it).
 */
export async function startDestination({ mode = 'ok', controls = false } = {}) {
  const accepted = [];
  const requests = [];
  const keys = new Set();
  const destination = { accepted, requests: 0, log: requests, mode, onApplied: null };

  const server = createServer(async (req, res) => {
    const finish = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    const read = async limit => {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > limit) return null;
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString('utf8');
    };

    try {
      // The demo's outage switch. JSON content type keeps browsers from calling it cross-origin.
      if (controls && req.method === 'POST' && req.url === '/__demo/mode' && req.headers['content-type'] === 'application/json') {
        destination.mode = JSON.parse(await read(256)).mode;
        return finish(200, { mode: destination.mode });
      }

      destination.requests += 1;
      requests.push({ headers: req.headers });
      if (req.method !== 'POST' || req.url !== '/orders') return finish(404, { error: 'not_found' });
      if (req.headers['content-type'] !== 'application/json') return finish(415, { error: 'json_required' });
      if (destination.mode === 'timeout') return;
      if (destination.mode === 'unavailable') return finish(503, { error: 'unavailable', message: 'Order service is down.' });
      if (destination.mode === 'redirect') return finish(302, {}, { location: '/elsewhere' });

      const text = await read(4096);
      if (text === null) return finish(413, { error: 'too_large' });
      const body = JSON.parse(text);
      const problem = destinationProblem(body);
      if (problem) return finish(422, { error: 'contract_mismatch', message: problem });

      const key = req.headers['idempotency-key'];
      if (key && keys.has(key)) return finish(200, { status: 'already_processed' });
      accepted.push(body);
      if (key) keys.add(key);

      if (destination.mode === 'hang-after-apply') {
        destination.mode = 'ok';
        destination.onApplied?.();
        return;
      }
      return finish(201, { status: 'created', orderId: body.orderId });
    } catch {
      return finish(400, { error: 'invalid_json' });
    }
  });
  server.requestTimeout = 2000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  destination.endpoint = `http://127.0.0.1:${server.address().port}/orders`;
  destination.close = async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  };
  return destination;
}
