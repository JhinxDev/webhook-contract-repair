/**
 * `npm run demo`: a narrated story against the real receiver, on 127.0.0.1 with
 * synthetic data. Every step is checked, so a run that prints the summary has
 * proved what it says. `--exit` stops afterwards (used by CI).
 */
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startDestination } from '../fixtures/destination.mjs';
import { createSimulator } from './simulator.mjs';

// --port sets the webhook port; the dashboard takes the next one.
const { values: options } = parseArgs({ options: { exit: { type: 'boolean' }, port: { type: 'string' } } });
const dbPath = fileURLToPath(new URL('../data/demo.sqlite', import.meta.url));
const receiverScript = fileURLToPath(new URL('./receiver.mjs', import.meta.url));
const pause = () => sleep(options.exit ? 0 : 1500);

/** The preferred port, or any free one if it is taken. */
function freePort(preferred) {
  const tryPort = port => new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(port, '127.0.0.1', () => {
      const { port: found } = probe.address();
      probe.close(() => resolve(found));
    });
  });
  return tryPort(preferred).catch(() => tryPort(0));
}

try {
  for (const suffix of ['', '-wal', '-shm']) rmSync(dbPath + suffix, { force: true });
} catch {
  console.error('The demo database is in use. Is another demo still running? Stop it first.');
  process.exit(1);
}

const destination = await startDestination({ controls: true });
const secrets = Object.fromEntries(['shop', 'stripe', 'github'].map(id => [id, randomBytes(32).toString('hex')]));
const port = await freePort(Number(options.port ?? 4180));
const adminPort = await freePort(port + 1);

// The demo never picks up real configuration from your shell.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(WEBHOOK_|DESTINATION_|RETRY_|WORKER_)/.test(name)));
Object.assign(env, {
  HOST: '127.0.0.1',
  PORT: String(port),
  ADMIN_PORT: String(adminPort),
  WEBHOOK_DB: dbPath,
  DESTINATION_URL: destination.endpoint,
  DESTINATION_TIMEOUT_MS: '2000',
  WEBHOOK_SECRET_SHOP: secrets.shop,
  WEBHOOK_SECRET_STRIPE: secrets.stripe,
  WEBHOOK_SECRET_GITHUB: secrets.github,
  RETRY_BASE_MS: '800',
  RETRY_MAX_MS: '4000',
  RETRY_MAX_ATTEMPTS: '6',
  WORKER_POLL_MS: '100',
  WORKER_LEASE_MS: '3000'
});

let child = null;
let url = '';
let hooksUrl = '';
let stopping = false;

function startChild() {
  return new Promise((resolve, reject) => {
    child = fork(receiverScript, [], { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    let ready = false;
    child.once('message', message => {
      ready = true;
      url = message.ready.dashboard;
      hooksUrl = message.ready.hooks;
      resolve();
    });
    // A kill from step 8 ends with a signal; a non-zero code is a real crash.
    child.once('exit', code => {
      if (!ready) reject(new Error(`The receiver stopped during startup (exit ${code}).`));
      else if (!stopping && code) shutdown(1);
    });
  });
}

async function shutdown(code = 0) {
  stopping = true;
  if (child?.exitCode === null && child.signalCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill();
    await exited;
  }
  await destination.close();
  process.exit(code);
}
process.once('SIGINT', () => shutdown(0));
process.once('SIGTERM', () => shutdown(0));

async function api(path, body) {
  const response = await fetch(url + path, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  assert.ok(response.ok, `${path} answered ${response.status}`);
  return response.json();
}

async function until(id, ready, what) {
  for (const deadline = Date.now() + 30_000; Date.now() < deadline; await sleep(50)) {
    const delivery = await api(`/api/events/${id}`);
    if (ready(delivery)) return delivery;
  }
  throw new Error(`Timed out waiting for delivery ${id} to be ${what}`);
}
const delivered = id => until(id, event => event.status === 'delivered', 'delivered');
const dead = id => until(id, event => event.status === 'dead', 'in the dead letter');

const step = title => console.log(`\n${title}`);
const say = line => console.log(`   ${line}`);

let next = 1041;
let simulator;

async function story() {
  await api('/api/demo/mapping', { value: 'v1' });

  step('1. A signed order arrives (Stripe-style signature)');
  const first = await simulator.good('stripe');
  assert.equal(first.status, 202);
  const paid = await delivered(first.body.id);
  say(`${paid.orderRef}: verified, saved, answered 202, then delivered (HTTP 201).`);
  await pause();

  step('2. The provider sends it again, then reuses the event id with other content');
  const again = await simulator.duplicate(first);
  const conflict = await simulator.conflict(first);
  assert.deepEqual([again.status, again.body.status, conflict.status], [200, 'duplicate', 409]);
  say('The repeat is recognised and not delivered twice. The changed one is refused (409).');
  await pause();

  step('3. Someone changes the price after signing');
  const forged = await simulator.tampered();
  assert.deepEqual([forged.status, forged.body.error], [401, 'SIGNATURE_MISMATCH']);
  say('401: the signature does not match. Nothing is stored or queued.');
  await pause();

  step('4. A genuine request, captured and played back an hour later');
  const old = await simulator.stale();
  assert.deepEqual([old.status, old.body.error], [401, 'TIMESTAMP_OUT_OF_TOLERANCE']);
  say('401: the timestamp is outside the window.');
  await pause();

  step('5. Two shop orders hit a mapping bug');
  const lost = [await simulator.good('shop'), await simulator.good('shop')];
  for (const order of lost) {
    const failed = await dead(order.body.id);
    assert.equal(failed.attemptLog[0].statusCode, 422);
    say(`${failed.orderRef}: the mapping sent {}, the destination answered 422. Kept in the dead letter.`);
  }
  await pause();

  step('6. A payload in the wrong shape (quantity "two", price as a float)');
  const wrong = await simulator.wrongShape();
  const invalid = await dead(wrong.body.id);
  assert.equal(invalid.reason.code, 'INVALID_PAYLOAD');
  assert.equal(invalid.attemptLog[0].request, null);
  say(`${invalid.orderRef}: ${invalid.reason.message}. Nothing was sent.`);
  await pause();

  step('7. The destination goes down');
  await api('/api/demo/destination', { value: 'down' });
  const during = await simulator.good('github');
  await until(during.body.id, event => event.attemptLog.filter(a => a.outcome === 'retry').length >= 2, 'retried twice');
  say('503 twice. The receiver backs off and keeps the order.');
  await api('/api/demo/destination', { value: 'up' });
  const survived = await delivered(during.body.id);
  say(`${survived.orderRef}: delivered on attempt ${survived.attemptLog.length} once the destination is back.`);
  await pause();

  step('8. The receiver is killed in the middle of a delivery');
  const applied = new Promise(resolve => { destination.onApplied = resolve; });
  destination.mode = 'hang-after-apply';
  const caught = await simulator.good('stripe');
  await applied;
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL');
  await exited;
  say('The destination had applied the order. The receiver never heard the answer.');
  await startChild();
  say('Restarted. The expired lease is found and the order is sent again with the same key...');
  const recovered = await delivered(caught.body.id);
  assert.equal(recovered.attemptLog[0].outcome, 'interrupted');
  assert.equal(recovered.attemptLog.at(-1).response.status, 'already_processed');
  say(`${recovered.orderRef}: the destination says it already has it. One order, not two.`);
  await pause();

  step('9. The mapping repair ships, and a dead order is replayed');
  await api('/api/demo/mapping', { value: 'v2' });
  await api(`/api/events/${lost[0].body.id}/replay`, {});
  const repaired = await delivered(lost[0].body.id);
  assert.deepEqual(repaired.attemptLog.map(attempt => attempt.statusCode), [422, 201]);
  say(`${repaired.orderRef}: 422 before the repair, 201 after it. Same stored original.`);

  const stats = await api('/api/stats');
  assert.equal(stats.delivered, destination.accepted.length);
  assert.equal(new Set(destination.accepted.map(order => order.orderId)).size, destination.accepted.length);
  assert.equal(stats.dead, 2);

  console.log(`
Delivered           ${stats.delivered}
Dead letter         ${stats.dead}   (kept, and waiting for you)
Duplicates ignored  ${stats.journal.duplicate}
Refused             ${stats.journal.rejected + stats.journal.conflict}

The destination holds ${destination.accepted.length} orders for ${stats.delivered} delivered events: none lost, none applied twice.`);
  return repaired.id;
}

try {
  await startChild();
  simulator = createSimulator({ url: hooksUrl, secrets, nextNumber: () => next++ });
  console.log('Webhook receiver demo. Synthetic data, everything on 127.0.0.1.');
  console.log(`Dashboard: ${url}`);
  console.log(`Webhooks:  ${hooksUrl}/hooks/{shop,stripe,github}`);
  if (!options.exit) await sleep(2500);
  const repairedId = await story();
  if (options.exit) await shutdown(0);
  console.log(`
Open ${url}/#event=${repairedId} to see the before and after.
Still in the dead letter: one shop order (press Replay) and one bad payload.
Command line:  npm run cli -- list --db data/demo.sqlite
Press Ctrl+C to stop.`);
} catch (error) {
  console.error(`\nThe demo failed: ${error.message}`);
  await shutdown(1);
}
