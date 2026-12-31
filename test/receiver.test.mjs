import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
import { loadConfig } from '../src/config.mjs';
import { startReceiver } from '../src/app.mjs';
import { send } from '../src/send.mjs';
import { defer, order, post, setup, envFor, tempDb, until, randomHex, SECRETS } from './helpers.mjs';

const done = (store, id, status = 'delivered') => until(() => store.get(id).event.status === status, `${id} ${status}`);

test('a genuine order is stored, answered 202 and delivered with a stable idempotency key', async t => {
  const { receiver, destination, store } = await setup(t);
  for (const [source, payload] of [
    ['shop', order(1)],
    ['stripe', { id: 'evt_st_2', data: { object: order(2).order } }],
    ['github', { order: order(3).order }]
  ]) {
    const response = await post(receiver.hooksUrl, source, payload);
    assert.equal(response.status, 202);
    await done(store, response.body.id);
  }
  assert.deepEqual(destination.accepted.map(item => item.orderId), ['order_1', 'order_2', 'order_3']);
  const keys = destination.log.map(entry => entry.headers['idempotency-key']);
  assert.deepEqual(keys.slice(0, 2), ['shop:evt_1', 'stripe:evt_st_2']);
  assert.match(keys[2], /^github:sha_/);
});

test('duplicates are answered 200 and delivered once; changed content under the same id is 409', async t => {
  const { receiver, destination, store } = await setup(t);
  const first = await post(receiver.hooksUrl, 'shop', order(1));
  await done(store, first.body.id);
  const again = await post(receiver.hooksUrl, 'shop', { ...order(1), sent_at: 'later, on a retry' });
  assert.deepEqual([again.status, again.body], [200, { status: 'duplicate', id: first.body.id, deliveryStatus: 'delivered' }]);
  const changed = await post(receiver.hooksUrl, 'shop', order(1, { quantity: '9' }));
  assert.deepEqual([changed.status, changed.body.error], [409, 'EVENT_CONTENT_CONFLICT']);
  assert.equal(destination.accepted.length, 1);
  assert.equal(destination.accepted[0].quantity, 2);
  assert.deepEqual(store.stats().journal.duplicate, 1);
  assert.equal(store.stats().total, 1);
});

test('tampered, unsigned, stale and wrongly signed requests are refused and never stored', async t => {
  const { receiver, destination, store } = await setup(t);
  const tampered = await post(receiver.hooksUrl, 'stripe', order(1, { unit_price: '0.01' }), { signedBody: JSON.stringify(order(1)) });
  const wrongSecret = await post(receiver.hooksUrl, 'shop', order(2), { secret: randomHex() });
  const stale = await post(receiver.hooksUrl, 'shop', order(3), { timestamp: Math.floor(Date.now() / 1000) - 3600 });
  const unsigned = await fetch(`${receiver.hooksUrl}/hooks/shop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(order(4)) });
  assert.deepEqual([tampered.status, tampered.body.error], [401, 'SIGNATURE_MISMATCH']);
  assert.deepEqual([wrongSecret.status, wrongSecret.body.error], [401, 'SIGNATURE_MISMATCH']);
  assert.deepEqual([stale.status, stale.body.error], [401, 'TIMESTAMP_OUT_OF_TOLERANCE']);
  assert.deepEqual([unsigned.status, (await unsigned.json()).error], [401, 'MISSING_SIGNATURE']);
  assert.equal(store.stats().total, 0);
  assert.equal(store.stats().journal.rejected, 4);
  assert.equal(destination.requests, 0);
});

test('a source without a secret is closed, and unknown sources look the same', async t => {
  const { receiver, store } = await setup(t, { env: { WEBHOOK_SECRET_GITHUB: '' } });
  for (const source of ['github', 'nope', 'constructor', '__proto__', 'shop/extra']) {
    const response = await fetch(`${receiver.hooksUrl}/hooks/${source}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 404, source);
  }
  assert.equal(store.stats().journal.rejected, 0);
});

test('wrong method, content type, size, JSON and depth are refused', async t => {
  const { receiver, store } = await setup(t);
  const url = `${receiver.hooksUrl}/hooks/shop`;
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { method: 'POST', body: 'a=b', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status, 415);
  assert.equal((await post(receiver.hooksUrl, 'shop', 'x'.repeat(70_000))).status, 413);
  for (const body of ['{', '[1]', 'null', '"text"', `${'['.repeat(100)}${']'.repeat(100)}`, `{"a":${'['.repeat(100)}${']'.repeat(100)}}`]) {
    const response = await post(receiver.hooksUrl, 'shop', body);
    assert.deepEqual([response.status, response.body.error], [400, 'INVALID_JSON'], body.slice(0, 20));
  }
  assert.equal(store.stats().total, 0);
});

test('an authentic order in the wrong shape is kept, explained, and never sent', async t => {
  const { receiver, destination, store } = await setup(t);
  const response = await post(receiver.hooksUrl, 'shop', order(1, { quantity: 'two' }));
  assert.equal(response.status, 202);
  assert.deepEqual(response.body.problems.map(problem => problem.field), ['order.quantity']);
  await done(store, response.body.id, 'dead');
  assert.equal(store.get(response.body.id).event.reason_code, 'INVALID_PAYLOAD');
  assert.equal(destination.requests, 0);
});

test('storage failure answers 503, so nothing is acknowledged that was not saved', async t => {
  const { receiver, store } = await setup(t);
  t.mock.method(store, 'ingest', () => { throw new Error('disk full'); });
  t.mock.method(console, 'error', () => {});
  const response = await post(receiver.hooksUrl, 'shop', order(1));
  assert.deepEqual([response.status, response.body.error], [503, 'STORAGE_UNAVAILABLE']);
});

test('refused requests keep metadata only, and only the newest ones', async t => {
  const { Store } = await import('../src/store.mjs');
  const store = new Store(':memory:', { rejectedLimit: 5 });
  t.after(() => store.close());
  for (let i = 0; i < 40; i++) store.reject({ source: 'shop', code: 'SIGNATURE_MISMATCH', bytes: i });
  assert.equal(store.journal({ outcomes: ['rejected'] }).length, 5);
  assert.equal(store.journal({ outcomes: ['rejected'] })[0].bytes, 39);
});

/** fetch refuses to set Host, so use http.request. */
const raw = (port, { path = '/api/stats', method = 'GET', headers = {}, body }) => new Promise((resolve, reject) => {
  const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
    let text = '';
    res.on('data', chunk => { text += chunk; });
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
  });
  req.on('error', reject);
  req.end(body);
});

test('the webhook port serves nothing but /hooks, even to a proxy that claims to be local', async t => {
  const { receiver } = await setup(t);
  const host = `127.0.0.1:${receiver.hooksPort}`;
  for (const path of ['/', '/app.js', '/api/stats', '/api/events', '/api/events/1', '/hooks/../api/stats']) {
    for (const headers of [{ host }, { host: `127.0.0.1:${receiver.port}` }]) {
      assert.equal((await raw(receiver.hooksPort, { path, headers })).status, 404, path);
    }
  }
  const replay = await raw(receiver.hooksPort, { path: '/api/dead-letters/replay', method: 'POST', headers: { host, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(replay.status, 404);
});

test('the dashboard stays on 127.0.0.1 even when webhooks are open to the network', async t => {
  const { receiver } = await setup(t, { env: { HOST: '0.0.0.0' } });
  assert.equal(receiver.adminAddress, '127.0.0.1');
  assert.equal((await post(receiver.hooksUrl, 'shop', order(1))).status, 202);
});

test('the dashboard and API answer loopback host names only (DNS rebinding)', async t => {
  const { receiver } = await setup(t);
  for (const host of [`127.0.0.1:${receiver.port}`, `localhost:${receiver.port}`]) {
    assert.equal((await raw(receiver.port, { headers: { host } })).status, 200);
  }
  for (const path of ['/api/stats', '/api/events', '/', '/app.js']) {
    const response = await raw(receiver.port, { path, headers: { host: 'attacker.example' } });
    assert.deepEqual([response.status, response.text], [403, '{"error":"LOCAL_ONLY"}']);
  }
});

test('another website cannot replay through your browser', async t => {
  const { receiver, store, destination } = await setup(t);
  const { body } = await post(receiver.hooksUrl, 'shop', order(1));
  await done(store, body.id);
  const path = `/api/events/${body.id}/replay`;
  const host = `127.0.0.1:${receiver.port}`;
  const attempts = [
    { headers: { host, origin: 'https://attacker.example', 'content-type': 'application/json' }, status: 403 },
    { headers: { host, origin: 'null', 'content-type': 'application/json' }, status: 403 },
    { headers: { host, 'content-type': 'text/plain' }, status: 415 },
    { headers: { host }, status: 415 }
  ];
  for (const { headers, status } of attempts) {
    assert.equal((await raw(receiver.port, { path, method: 'POST', headers, body: '{}' })).status, status);
  }
  assert.equal(store.get(body.id).event.replays, 0);
  assert.equal(destination.requests, 1);
  const allowed = await raw(receiver.port, { path, method: 'POST', headers: { host, origin: `http://${host}`, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(allowed.status, 200);
  await until(() => destination.requests === 2, 'the replayed request');
  assert.equal(destination.accepted.length, 1, 'same key, applied once');
});

test('security headers, no traversal, and demo controls absent outside the demo', async t => {
  const { receiver } = await setup(t);
  const home = await fetch(receiver.url);
  assert.match(home.headers.get('content-security-policy'), /default-src 'none'; script-src 'self'/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  for (const path of ['/..%2f..%2fpackage.json', '/src/app.mjs', '/package.json', '/constructor']) {
    assert.equal((await fetch(receiver.url + path)).status, 404, path);
  }
  const demo = await fetch(`${receiver.url}/api/demo/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"value":"good"}' });
  assert.equal(demo.status, 404);
});

test('the REST API lists, filters, shows and validates', async t => {
  const { receiver, store } = await setup(t);
  const { body } = await post(receiver.hooksUrl, 'shop', order(1));
  await done(store, body.id);
  const get = async path => { const response = await fetch(receiver.url + path); return { status: response.status, body: await response.json() }; };
  assert.equal((await get('/api/health')).body.ok, true);
  assert.equal((await get('/api/stats')).body.delivered, 1);
  assert.equal((await get('/api/events?status=delivered&source=shop')).body.events.length, 1);
  assert.equal((await get('/api/events?status=dead')).body.events.length, 0);
  const one = (await get(`/api/events/${body.id}`)).body;
  assert.equal(one.idempotencyKey, 'shop:evt_1');
  assert.deepEqual(one.attemptLog[0].request, { eventId: 'evt_1', orderId: 'order_1', quantity: 2, unitPriceCents: 1995, currency: 'CAD' });
  assert.ok((await get('/api/activity')).body.activity.length >= 2);
  for (const path of ['/api/events?status=nope', '/api/events?limit=0', '/api/events?limit=abc', '/api/journal?outcome=x']) {
    assert.equal((await get(path)).status, 400, path);
  }
  assert.equal((await get('/api/events/999')).status, 404);
});

test('the destination token is sent but never stored or shown, even if echoed back', async t => {
  const { createServer } = await import('node:http');
  const token = randomHex();
  let seen;
  const echo = createServer((req, res) => {
    seen = req.headers.authorization;
    res.writeHead(422, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: `you sent ${req.headers.authorization}` }));
  });
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  defer(t, () => { echo.closeAllConnections(); echo.close(); });
  const config = loadConfig(envFor(tempDb(t), `http://127.0.0.1:${echo.address().port}/orders`, { DESTINATION_TOKEN: token }));
  const receiver = await startReceiver({ config });
  defer(t, () => receiver.close());
  const { body } = await post(receiver.hooksUrl, 'shop', order(1));
  await done(receiver.store, body.id, 'dead');
  assert.equal(seen, `Bearer ${token}`);
  const shown = await (await fetch(`${receiver.url}/api/events/${body.id}`)).text();
  assert.doesNotMatch(shown, new RegExp(token));
  assert.match(shown, /\[redacted\]/);
  assert.doesNotMatch(JSON.stringify(receiver.store.get(body.id).attempts), new RegExp(token));
  for (const secret of Object.values(SECRETS)) assert.doesNotMatch(shown, new RegExp(secret));
});

test('an echoed token survives no excerpt limit, short body or JSON spelling', async t => {
  const { createServer } = await import('node:http');
  // Slashes, plus and equals signs, as in a base64 token.
  const token = `${randomHex()}/${randomHex()}+=`;
  let reply;
  const echo = createServer((req, res) => reply(res));
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  defer(t, () => { echo.closeAllConnections(); echo.close(); });
  const answer = async text => {
    reply = typeof text === 'function' ? text : res => { res.writeHead(422); res.end(text); };
    return send({ url: `http://127.0.0.1:${echo.address().port}/`, token, body: '{}', timeoutMs: 5000 });
  };
  const decoded = text => text.replaceAll('\\/', '/').replace(/\\u([0-9a-f]{4})/gi, (all, hex) => String.fromCharCode(parseInt(hex, 16)));
  // As PHP, Go, Gson and .NET encoders write these characters.
  const escaped = text => JSON.stringify(text).replaceAll('/', '\\/').replaceAll('+', '\\u002B').replaceAll('=', '\\u003d');
  const results = {
    across: await answer(`${'x'.repeat(590)}${token} tail`),
    repeated: await answer(token.repeat(40)),
    short: await answer(`you sent Bearer ${token.slice(0, 70)}`),
    escaped: await answer(`{"message":${escaped(`you sent ${token}`)}}`),
    escapedAcross: await answer(`{"message":${escaped(`${'x'.repeat(570)}${token}`)}}`),
    insideEscape: await answer(`{"message":"you sent ${token.slice(0, 48)}\\u002`),
    broken: await answer(res => {
      res.writeHead(500, { 'content-length': '999' });
      res.write(`Bearer ${token.slice(0, 40)}`, () => setTimeout(() => res.destroy(), 50));
    })
  };
  for (const [name, result] of Object.entries(results)) {
    const shown = decoded(`${result.excerpt} ${result.detail ?? ''}`);
    assert.ok(!shown.includes(token.slice(0, 8)) && !shown.includes(token.slice(-8)), name);
    assert.ok(Buffer.byteLength(result.excerpt) <= 600, name);
  }
  assert.equal(results.across.excerpt, `${'x'.repeat(590)}[redacted]`);
  assert.equal(results.short.excerpt, 'you sent Bearer ');
  assert.match(results.escaped.excerpt, /withheld/);
});

test('the destination token is trimmed once, so what is sent is what gets redacted', async t => {
  const { createServer } = await import('node:http');
  // Starts with the last letter of the answer, which must not be mistaken for a partial echo.
  const token = `d${randomHex()}`;
  let seen;
  const echo = createServer((req, res) => {
    seen = req.headers.authorization;
    res.writeHead(422);
    res.end(`${seen} was refused`);
  });
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  defer(t, () => { echo.closeAllConnections(); echo.close(); });
  const url = `http://127.0.0.1:${echo.address().port}/`;
  const load = value => loadConfig(envFor(tempDb(t), url, { DESTINATION_TOKEN: value })).destination;

  const result = await send({ url, token: load(`${token}\r\n`).token, body: '{}', timeoutMs: 5000 });
  assert.equal(seen, `Bearer ${token}`);
  assert.equal(result.excerpt, 'Bearer [redacted] was refused');
  assert.equal(load(`  ${token}\t`).token, token);
  for (const inside of [' ', '\t', '\n', '\u0007', '\u00e9']) {
    assert.throws(() => load(`${token}${inside}x`), error => /DESTINATION_TOKEN/.test(error.message) && !error.message.includes(token));
  }
});

test('an echo wrapped in more layers of JSON withholds the whole answer', async t => {
  const { createServer } = await import('node:http');
  const token = `${randomHex()}/+=`;
  let reply;
  const echo = createServer((req, res) => { res.writeHead(422); res.end(reply); });
  await new Promise(resolve => echo.listen(0, '127.0.0.1', resolve));
  defer(t, () => { echo.closeAllConnections(); echo.close(); });
  const slashed = token.replaceAll('/', '\\/');
  const replies = {
    nested: JSON.stringify({ message: `upstream said {"auth":"${slashed}"}` }),
    doubleUnicode: JSON.stringify({ body: JSON.stringify({ auth: token }).replaceAll('/', '\\u002f') }),
    escapedBackslash: `{"message":"${token.replace('/', '\\u005cu002f')}"}`,
    cutOff: `{"message":"{\\"auth\\":\\"${token.slice(0, 40)}\\\\u002`
  };
  for (const [name, text] of Object.entries(replies)) {
    reply = text;
    const result = await send({ url: `http://127.0.0.1:${echo.address().port}/`, token, body: '{}', timeoutMs: 5000 });
    assert.match(result.excerpt, /^\[response withheld/, name);
    assert.equal(result.detail, 'HTTP 422', name);
  }
});

test('configuration fails closed', () => {
  const load = extra => () => loadConfig({ DESTINATION_URL: 'http://127.0.0.1:1/orders', ...extra });
  assert.throws(load({ DESTINATION_URL: 'http://example.com/orders' }), /https/);
  assert.throws(load({ DESTINATION_URL: 'https://user:pass@example.com/' }), /credentials/);
  assert.throws(load({ DESTINATION_URL: 'https://example.com/?key=1' }), /query/);
  assert.throws(load({ DESTINATION_URL: 'file:///etc/passwd' }), /https/);
  assert.throws(load({ WEBHOOK_SECRET_SHOP: 'short' }), /at least 16/);
  assert.throws(load({ RETRY_MAX_ATTEMPTS: '0' }), /RETRY_MAX_ATTEMPTS/);
  assert.throws(load({ DESTINATION_TIMEOUT_MS: '9000', WORKER_LEASE_MS: '8000' }), /longer than/);
  assert.equal(load({})().host, '127.0.0.1');
  assert.equal(loadConfig({ DESTINATION_URL: 'https://api.example.com/orders' }).destination.url, 'https://api.example.com/orders');
});

test('the receiver refuses to start without a secret or a destination', async t => {
  const dbPath = tempDb(t);
  await assert.rejects(startReceiver({ config: loadConfig({ WEBHOOK_DB: dbPath }) }), /DESTINATION_URL/);
  await assert.rejects(startReceiver({ config: loadConfig({ WEBHOOK_DB: dbPath, DESTINATION_URL: 'http://127.0.0.1:1/' }) }), /WEBHOOK_SECRET/);
});

test('the dashboard never turns data into markup and calls no other host', () => {
  const read = name => readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8');
  assert.doesNotMatch(read('app.js'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
  for (const name of ['app.js', 'app.css', 'index.html']) {
    assert.doesNotMatch(read(name).replaceAll('http://www.w3.org/2000/svg', ''), /https?:\/\//, name);
  }
});
