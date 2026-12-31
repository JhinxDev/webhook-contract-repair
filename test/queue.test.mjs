// Retry, backoff, dead letter and replay, on a manual clock: no sleeping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { brokenMap } from '../fixtures/payload.mjs';
import { mapOrder } from '../src/map-order.mjs';
import { send } from '../src/send.mjs';
import { Store } from '../src/store.mjs';
import { backoffMs } from '../src/worker.mjs';
import { defer, queue, tempDb } from './helpers.mjs';

test('backoff doubles, is capped and stays within its jitter', () => {
  const policy = { baseMs: 1000, maxMs: 8000, jitter: 0.2 };
  const middle = () => 0.5;
  assert.deepEqual([1, 2, 3, 4, 5, 20].map(n => backoffMs(n, policy, middle)), [1000, 2000, 4000, 8000, 8000, 8000]);
  assert.equal(backoffMs(2, policy, () => 0), 1600);
  assert.equal(backoffMs(2, policy, () => 0.999999), 2400);
  assert.equal(backoffMs(20, policy, () => 0.999999), 8000);
});

test('a failing destination is retried on schedule, then the event lands in the dead letter', async t => {
  const { add, worker, event, clock, destination, store } = await queue(t, { destinationMode: 'unavailable', maxAttempts: 4 });
  const { id } = add();
  for (const [attempt, wait] of [[1, 1000], [2, 2000], [3, 4000]]) {
    assert.equal(await worker.drain(), 1);
    assert.equal(event(id).status, 'retrying');
    assert.equal(event(id).next_attempt_at, clock.now + wait);
    clock.now += wait - 1;
    assert.equal(await worker.drain(), 0, `attempt ${attempt + 1} is not early`);
    clock.now += 1;
  }
  await worker.drain();
  assert.equal(event(id).status, 'dead');
  assert.equal(event(id).reason_code, 'DESTINATION_UNAVAILABLE');
  assert.equal(destination.requests, 4);
  assert.deepEqual(store.get(id).attempts.map(a => [a.outcome, a.status_code]), [['retry', 503], ['retry', 503], ['retry', 503], ['dead', 503]]);
  clock.now += 3_600_000;
  assert.equal(await worker.drain(), 0, 'a dead letter is never retried on its own');
});

test('delivery succeeds once the destination recovers', async t => {
  const { add, worker, event, clock, destination } = await queue(t, { destinationMode: 'unavailable' });
  const { id } = add();
  await worker.drain();
  destination.mode = 'ok';
  clock.now += 1000;
  await worker.drain();
  assert.equal(event(id).status, 'delivered');
  assert.equal(event(id).reason_code, null);
});

test('a permanent rejection goes straight to the dead letter after one request', async t => {
  const { add, worker, event, destination } = await queue(t, { mapping: () => ({ version: 'v1', map: brokenMap }) });
  const { id } = add();
  await worker.drain();
  assert.equal(event(id).status, 'dead');
  assert.equal(event(id).reason_code, 'DESTINATION_REJECTED');
  assert.match(event(id).reason_detail, /^HTTP 422: Missing eventId/);
  assert.equal(destination.requests, 1);
});

test('the repair story: 422 with the broken mapping, 201 after the fix, from the same stored event', async t => {
  let version = 'v1';
  const { add, worker, event, store, destination } = await queue(t, {
    mapping: () => ({ version, map: version === 'v1' ? brokenMap : mapOrder })
  });
  const { id } = add();
  await worker.drain();
  version = 'v2';
  assert.deepEqual(store.replay(id), { ok: true, id, action: 'requeued', previousStatus: 'dead' });
  await worker.drain();
  assert.equal(event(id).status, 'delivered');
  assert.deepEqual(store.get(id).attempts.map(a => [a.mapping, a.status_code, a.trigger, a.request_body === '{}']),
    [['v1', 422, 'auto', true], ['v2', 201, 'replay', false]]);
  assert.equal(destination.accepted.length, 1);
});

test('replaying a delivered event resends the same key and the destination applies it once', async t => {
  const { add, worker, store, destination, event } = await queue(t);
  const { id } = add();
  await worker.drain();
  assert.equal(store.replay(id).action, 'requeued');
  await worker.drain();
  assert.equal(event(id).status, 'delivered');
  assert.equal(destination.requests, 2);
  assert.equal(destination.accepted.length, 1);
  assert.deepEqual(destination.log.map(r => r.headers['idempotency-key']), ['shop:evt_1', 'shop:evt_1']);
});

test('replay gives a fresh retry budget, brings waiting work forward and refuses work in flight', async t => {
  const { add, worker, event, store, clock } = await queue(t, { destinationMode: 'unavailable', maxAttempts: 2 });
  const { id } = add();
  await worker.drain();
  assert.equal(store.replay(id).action, 'brought_forward');
  assert.equal(event(id).next_attempt_at, clock.now);
  await worker.drain();
  assert.equal(event(id).status, 'dead');
  store.replay(id);
  assert.equal(event(id).attempts, 0);
  const job = store.claim({ leaseMs: 1000 });
  assert.deepEqual(store.replay(job.id), { ok: false, code: 'IN_FLIGHT' });
  assert.deepEqual(store.replay(12345), { ok: false, code: 'NOT_FOUND' });
});

test('replaying all dead letters queues only the dead ones', async t => {
  const { add, worker, store, destination } = await queue(t);
  add(1, { quantity: 'two' });
  add(2, { quantity: 'three' });
  add(3);
  await worker.drain();
  assert.equal(store.stats().dead, 2);
  assert.equal(store.replayDead(), 2);
  assert.deepEqual([store.stats().queued, store.stats().delivered], [2, 1]);
  await worker.drain();
  assert.equal(destination.requests, 1);
});

test('timeouts and unreachable destinations are retryable', async t => {
  const { add, worker, event, store } = await queue(t, { destinationMode: 'timeout' });
  const { id } = add();
  await worker.drain();
  assert.equal(event(id).status, 'retrying');
  assert.equal(store.get(id).attempts[0].error_code, 'TIMEOUT');
  const closed = await send({ url: 'http://127.0.0.1:1/orders', body: '{}', timeoutMs: 500 });
  assert.deepEqual([closed.kind, closed.errorCode], ['retry', 'UNREACHABLE']);
});

test('redirects are never followed, and Retry-After is read from a 429', async t => {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/moved') return res.writeHead(302, { location: '/elsewhere' }).end();
    res.writeHead(429, { 'retry-after': '30' }).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const moved = await send({ url: `${base}/moved`, body: '{}', timeoutMs: 1000 });
  assert.deepEqual([moved.kind, moved.statusCode], ['reject', 302]);
  assert.deepEqual(hits, ['/moved']);
  const busy = await send({ url: `${base}/busy`, body: '{}', timeoutMs: 1000 });
  assert.deepEqual([busy.kind, busy.retryAfterMs], ['retry', 30_000]);
});

test('an event that keeps killing the worker ends in the dead letter instead of looping', async t => {
  const { add, store, clock, event } = await queue(t);
  const { id } = add();
  for (let round = 1; round <= 3; round++) {
    assert.ok(store.claim({ leaseMs: 1000 }));
    assert.equal(store.recover({ maxAttempts: 3 }), 0, 'a live lease is left alone');
    clock.now += 1000;
    assert.equal(store.recover({ maxAttempts: 3 }), 1);
  }
  assert.equal(event(id).status, 'dead');
  assert.equal(event(id).reason_code, 'INTERRUPTED');
  assert.deepEqual(store.get(id).attempts.map(a => a.outcome), ['interrupted', 'interrupted', 'interrupted']);
});

test('a late failure from a worker that lost its lease changes nothing; a late success counts', async t => {
  const { add, store, clock, event } = await queue(t);
  const { id } = add();
  const slow = store.claim({ leaseMs: 1000 });
  clock.now += 1000;
  store.recover({ maxAttempts: 8 });
  const fresh = store.claim({ leaseMs: 1000 });
  store.finish(slow, { outcome: 'dead', reasonCode: 'DESTINATION_REJECTED' });
  assert.equal(event(id).status, 'delivering');
  store.finish(slow, { outcome: 'delivered', statusCode: 201 });
  assert.equal(event(id).status, 'delivered');
  store.finish(fresh, { outcome: 'retry', nextAttemptAt: clock.now });
  assert.equal(event(id).status, 'delivered');
});

test('everything survives closing and reopening the database', t => {
  const path = tempDb(t);
  const first = new Store(path);
  first.ingest({ source: 'shop', eventKey: 'evt_1', fingerprint: 'a', orderRef: 'order_1', rawBody: Buffer.from('{}') });
  first.setSetting('k', 'v');
  first.close();
  const second = new Store(path);
  defer(t, () => second.close());
  assert.equal(second.stats().queued, 1);
  assert.equal(second.setting('k'), 'v');
});

test('a database from another version is refused, not rewritten', t => {
  const path = tempDb(t);
  const other = new DatabaseSync(path);
  other.exec('CREATE TABLE events (event_id TEXT PRIMARY KEY)');
  other.close();
  const before = readFileSync(path);
  assert.throws(() => new Store(path), /INCOMPATIBLE_DATABASE/);
  assert.deepEqual(readFileSync(path), before, 'not one byte changed');
});
