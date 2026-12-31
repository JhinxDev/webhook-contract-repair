/**
 * Two listeners, on purpose. The webhook port is the one you expose, and it has
 * exactly one route: /hooks/:source. The dashboard and /api are a second port
 * bound to 127.0.0.1, so a reverse proxy pointed at the webhooks cannot publish
 * them by accident.
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { validateOrder } from './map-order.mjs';
import { verifySignature } from './signatures.mjs';
import { SOURCES, identify, tooDeep } from './sources.mjs';
import { STATUSES } from './store.mjs';
import { detail, journalEntry, summary } from './views.mjs';

const MAX_BODY = 64 * 1024;
const JSON_TYPE = /^application\/json\s*(;|$)/i;
const ID = /^\d{1,15}$/;

const asset = (path, type) => ({ type, body: readFileSync(new URL(path, import.meta.url)) });
const loadAssets = () => ({
  '/': asset('../web/index.html', 'text/html; charset=utf-8'),
  '/app.js': asset('../web/app.js', 'text/javascript; charset=utf-8'),
  '/app.css': asset('../web/app.css', 'text/css; charset=utf-8'),
  '/logo.svg': asset('../docs/assets/logo.svg', 'image/svg+xml')
});

const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store'
};

function reply(res, status, body, headers = {}) {
  res.writeHead(status, { ...HEADERS, 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

/** The body as bytes, or null once it passes the limit. */
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) resolve(null);
      else chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function ingest(context, req, res, sourceId) {
  const { config, store, worker } = context;
  const refuse = (status, code, bytes = 0, headers) => {
    store.reject({ source: sourceId, code, bytes });
    reply(res, status, { error: code }, headers);
  };

  if (!JSON_TYPE.test(req.headers['content-type'] ?? '')) return refuse(415, 'JSON_REQUIRED');
  const rawBody = await readBody(req, MAX_BODY);
  if (rawBody === null) return refuse(413, 'BODY_TOO_LARGE', MAX_BODY, { connection: 'close' });

  // Signature first: unauthenticated bytes are never parsed or stored.
  const verdict = verifySignature({
    scheme: SOURCES[sourceId].scheme,
    headers: req.headers,
    rawBody,
    secrets: config.secrets[sourceId],
    toleranceSeconds: config.toleranceSeconds
  });
  if (!verdict.ok) return refuse(401, verdict.code, rawBody.length);

  let body;
  try {
    body = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return refuse(400, 'INVALID_JSON', rawBody.length);
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body) || tooDeep(body)) return refuse(400, 'INVALID_JSON', rawBody.length);

  const { eventKey, fingerprint, orderRef, envelope } = identify(sourceId, body, rawBody);
  let result;
  try {
    result = store.ingest({ source: sourceId, eventKey, fingerprint, orderRef, rawBody });
  } catch (error) {
    // Not saved means not acknowledged: the sender must try again.
    console.error('ingest:', error.message);
    return reply(res, 503, { error: 'STORAGE_UNAVAILABLE' }, { 'retry-after': '30' });
  }

  if (result.outcome === 'conflict') return reply(res, 409, { error: 'EVENT_CONTENT_CONFLICT', id: result.id });
  if (result.outcome === 'duplicate') return reply(res, 200, { status: 'duplicate', id: result.id, deliveryStatus: result.status });

  worker.wake();
  // An authentic but wrong-shaped order is kept, and the sender is told why.
  const problems = validateOrder(envelope);
  reply(res, 202, { status: 'accepted', id: result.id, ...(problems.length ? { problems } : {}) });
}

function destinationHealth(store) {
  const last = store.lastDelivery();
  if (!last) return { state: 'unknown', checkedAt: null };
  const down = last.status_code === null || last.status_code >= 500 || last.status_code === 429;
  return { state: down ? 'down' : 'up', checkedAt: new Date(last.finished_at).toISOString() };
}

function intParam(url, name, fallback, max) {
  const raw = url.searchParams.get(name);
  if (raw === null) return fallback;
  return ID.test(raw) && Number(raw) >= 1 && Number(raw) <= max ? Number(raw) : NaN;
}

async function readApi(context, res, url) {
  const { config, store, resolveMapping, demo } = context;
  const path = url.pathname;

  if (path === '/api/health') return reply(res, 200, { ok: true });
  if (path === '/api/stats') {
    return reply(res, 200, {
      ...store.stats(),
      mapping: resolveMapping('shop').version,
      destination: destinationHealth(store),
      sources: Object.entries(SOURCES).map(([id, source]) => ({ id, label: source.label, scheme: source.scheme, open: config.secrets[id].length > 0 })),
      demo: demo ? await demo.state() : null
    });
  }
  if (path === '/api/events') {
    const status = url.searchParams.get('status') ?? undefined;
    const source = url.searchParams.get('source') ?? undefined;
    const limit = intParam(url, 'limit', 100, 200);
    const before = intParam(url, 'before', undefined, Number.MAX_SAFE_INTEGER);
    if ((status && !STATUSES.includes(status)) || (source && !Object.hasOwn(SOURCES, source)) || Number.isNaN(limit) || Number.isNaN(before)) {
      return reply(res, 400, { error: 'INVALID_QUERY' });
    }
    return reply(res, 200, { events: store.list({ status, source, limit, before }).map(summary) });
  }
  if (path === '/api/activity') {
    const limit = intParam(url, 'limit', 60, 200);
    if (Number.isNaN(limit)) return reply(res, 400, { error: 'INVALID_QUERY' });
    return reply(res, 200, { activity: store.activity({ limit }).map(journalEntry) });
  }
  if (path === '/api/journal') {
    const outcome = url.searchParams.get('outcome') ?? 'rejected';
    const limit = intParam(url, 'limit', 100, 200);
    if (!['accepted', 'duplicate', 'conflict', 'rejected', 'replayed'].includes(outcome) || Number.isNaN(limit)) {
      return reply(res, 400, { error: 'INVALID_QUERY' });
    }
    return reply(res, 200, { entries: store.journal({ outcomes: [outcome], limit }).map(journalEntry) });
  }
  const match = /^\/api\/events\/(\d{1,15})$/.exec(path);
  if (match) {
    const record = store.get(Number(match[1]));
    return record ? reply(res, 200, detail(record, { resolveMapping })) : reply(res, 404, { error: 'NOT_FOUND' });
  }
  return reply(res, 404, { error: 'NOT_FOUND' });
}

async function writeApi(context, req, res, url) {
  const { store, worker, demo } = context;
  const path = url.pathname;
  const raw = await readBody(req, 1024);
  if (raw === null) return reply(res, 413, { error: 'BODY_TOO_LARGE' }, { connection: 'close' });

  const replay = /^\/api\/events\/(\d{1,15})\/replay$/.exec(path);
  if (replay) {
    const result = store.replay(Number(replay[1]));
    if (!result.ok) return reply(res, result.code === 'NOT_FOUND' ? 404 : 409, { error: result.code });
    worker.wake();
    return reply(res, 200, result);
  }
  if (path === '/api/dead-letters/replay') {
    const replayed = store.replayDead();
    worker.wake();
    return reply(res, 200, { ok: true, replayed });
  }

  // Demo controls exist only when the demo wired them in.
  const action = demo && /^\/api\/demo\/(send|destination|mapping)$/.exec(path)?.[1];
  if (action) {
    let value;
    try {
      value = JSON.parse(raw.toString('utf8')).value;
    } catch {
      value = undefined;
    }
    const allowed = { send: ['good', 'duplicate', 'tampered', 'stale', 'wrong-shape'], destination: ['up', 'down'], mapping: ['v1', 'v2'] }[action];
    if (!allowed.includes(value)) return reply(res, 400, { error: 'INVALID_VALUE', allowed });
    const result = await demo[action](value);
    worker.wake();
    return reply(res, 200, { ok: true, result });
  }
  return reply(res, 404, { error: 'NOT_FOUND' });
}

/** A fixed base: the Host header never takes part in routing. */
const parseUrl = req => new URL(req.url, 'http://receiver.invalid');

async function routeHooks(context, req, res) {
  const path = parseUrl(req).pathname;
  const sourceId = path.startsWith('/hooks/') ? path.slice('/hooks/'.length) : '';
  // An unknown source and one without a secret look the same from outside.
  if (!Object.hasOwn(SOURCES, sourceId) || !context.config.secrets[sourceId].length) return reply(res, 404, { error: 'UNKNOWN_SOURCE' });
  if (req.method !== 'POST') return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' }, { allow: 'POST' });
  return ingest(context, req, res, sourceId);
}

async function routeAdmin(context, req, res) {
  const url = parseUrl(req);
  const path = url.pathname;

  // The socket is loopback by binding. Checking the Host header as well stops
  // DNS rebinding, where a website's own name resolves to 127.0.0.1.
  const port = req.socket.localPort;
  const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!hosts.includes(req.headers.host)) return reply(res, 403, { error: 'LOCAL_ONLY' });

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (path.startsWith('/api/')) return readApi(context, res, url);
    const file = Object.hasOwn(context.assets, path) ? context.assets[path] : null;
    if (!file) return reply(res, 404, { error: 'NOT_FOUND' });
    res.writeHead(200, { ...HEADERS, 'content-type': file.type });
    return res.end(file.body);
  }

  if (req.method !== 'POST' || !path.startsWith('/api/')) return reply(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  // Another website must not be able to press Replay through your browser.
  const { origin } = req.headers;
  if (origin !== undefined && !hosts.some(host => origin === `http://${host}`)) return reply(res, 403, { error: 'CROSS_ORIGIN' });
  if (!JSON_TYPE.test(req.headers['content-type'] ?? '')) return reply(res, 415, { error: 'JSON_REQUIRED' });
  return writeApi(context, req, res, url);
}

function listener(route, context) {
  const server = createServer((req, res) => {
    route(context, req, res).catch(error => {
      console.error('http:', error.message);
      if (res.headersSent) res.destroy();
      else reply(res, 500, { error: 'INTERNAL' });
    });
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5000;
  return server;
}

export const createHookServer = context => listener(routeHooks, context);

export function createAdminServer(context) {
  context.assets = loadAssets();
  return listener(routeAdmin, context);
}
