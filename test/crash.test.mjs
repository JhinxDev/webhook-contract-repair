// Real processes: killed at exact points, or racing each other on one database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { createWorker } from '../src/worker.mjs';
import { loadConfig } from '../src/config.mjs';
import { startDestination } from '../fixtures/destination.mjs';
import { defer, envFor, order, post, tempDb, until } from './helpers.mjs';

const worker = fileURLToPath(new URL('../fixtures/crash-worker.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

const crash = (path, operation, at) => {
  const child = spawnSync(process.execPath, [worker, path, operation, at], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(child.status, 86, child.stderr);
};
const open = (t, path) => {
  const store = new Store(path);
  defer(t, () => store.close());
  return store;
};

for (const [phase, saved] of [['before-receipt-commit', 0], ['after-receipt-commit', 1]]) {
  test(`killed ${phase}: the sender retries and there is exactly one event`, t => {
    const path = tempDb(t);
    crash(path, 'ingest', phase);
    const store = open(t, path);
    assert.equal(store.stats().total, saved);
    const retry = store.ingest({ source: 'shop', eventKey: 'evt_1', fingerprint: 'same', orderRef: 'order_1', rawBody: Buffer.from('{}') });
    assert.equal(retry.outcome, saved ? 'duplicate' : 'accepted');
    assert.equal(store.stats().total, 1);
  });
}

test('killed while holding a job: the lease expires and another worker sends it', async t => {
  const path = tempDb(t);
  spawnSync(process.execPath, [worker, path, 'ingest'], { timeout: 20_000 });
  crash(path, 'claim-and-die', 'none');
  const destination = await startDestination();
  defer(t, () => destination.close());
  const store = open(t, path);
  assert.equal(store.stats().delivering, 1);
  await createWorker({ store, config: loadConfig(envFor(path, destination.endpoint)) }).drain();
  assert.equal(store.stats().delivered, 1);
  assert.deepEqual(store.get(1).attempts.map(a => a.outcome), ['interrupted', 'delivered']);
});

/** Start the real receiver as its own process. */
async function serve(t, env) {
  const child = spawn(process.execPath, [cli, 'serve'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  defer(t, async () => { child.kill('SIGKILL'); await exited; });
  let output = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  const url = await until(() => /Dashboard: (http:\S+)/.exec(output)?.[1], `receiver start: ${output}`);
  const hooksUrl = /Webhooks:\s+(http:\S+)\/hooks\//.exec(output)[1];
  return { url, hooksUrl, kill: async () => { child.kill('SIGKILL'); await exited; } };
}

test('the receiver is killed mid delivery: after restart the order is re-sent with the same key and applied once', async t => {
  const path = tempDb(t);
  const destination = await startDestination();
  defer(t, () => destination.close());
  const env = envFor(path, destination.endpoint, { DESTINATION_TIMEOUT_MS: '2000', WORKER_LEASE_MS: '2500', WORKER_POLL_MS: '50' });

  const applied = new Promise(resolve => { destination.onApplied = resolve; });
  destination.mode = 'hang-after-apply';
  let receiver = await serve(t, env);
  const accepted = await post(receiver.hooksUrl, 'shop', order(1));
  assert.equal(accepted.status, 202);
  await applied;
  await receiver.kill();
  assert.equal(destination.accepted.length, 1, 'the destination already applied it');

  receiver = await serve(t, env);
  const after = await until(async () => {
    const detail = await (await fetch(`${receiver.url}/api/events/${accepted.body.id}`)).json();
    return detail.status === 'delivered' && detail;
  }, 'redelivery');
  assert.deepEqual(after.attemptLog.map(a => a.outcome), ['interrupted', 'delivered']);
  assert.equal(after.attemptLog[1].response.status, 'already_processed');
  assert.deepEqual(destination.log.map(r => r.headers['idempotency-key']), ['shop:evt_1', 'shop:evt_1']);
  assert.equal(destination.accepted.length, 1, 'applied once, though sent twice');
});

/** Start several processes, release them together, collect their output. */
async function race(t, path, operation, copies = 4) {
  const children = Array.from({ length: copies }, () => fork(worker, [path, operation], { silent: true }));
  defer(t, () => children.forEach(child => child.kill()));
  const results = children.map(child => new Promise((resolve, reject) => {
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => (code === 0 ? resolve(out.trim()) : reject(new Error(err || `exit ${code}`))));
  }));
  await Promise.all(children.map(child => new Promise(resolve => child.once('message', resolve))));
  children.forEach(child => child.send('go'));
  return Promise.all(results);
}

test('processes receiving the same delivery at once store it once', { timeout: 40_000 }, async t => {
  const path = tempDb(t);
  new Store(path).close();
  const outcomes = await race(t, path, 'ingest');
  assert.deepEqual(outcomes.sort(), ['accepted', 'duplicate', 'duplicate', 'duplicate']);
  const store = open(t, path);
  assert.equal(store.stats().total, 1);
});

test('processes claiming from one queue never take the same event', { timeout: 40_000 }, async t => {
  const path = tempDb(t);
  const seed = new Store(path);
  for (let i = 0; i < 60; i++) seed.ingest({ source: 'shop', eventKey: `evt_${i}`, fingerprint: 'x', orderRef: null, rawBody: Buffer.from('{}') });
  seed.close();
  const claimed = (await race(t, path, 'claim')).flatMap(line => JSON.parse(line));
  assert.equal(claimed.length, 60);
  assert.equal(new Set(claimed).size, 60);
});
