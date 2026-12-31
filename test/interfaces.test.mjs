// The CLI and the MCP server, run as real processes against one database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defer, queue, tempDb } from './helpers.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 20_000 });
const json = (...args) => {
  const result = run(...args, '--json');
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
};

async function seeded(t) {
  const q = await queue(t);
  q.add(1);
  q.add(2, { quantity: 'two' });
  await q.worker.drain();
  return q;
}

test('the CLI lists, shows, counts and replays, as text and as JSON', async t => {
  const { dbPath, event } = await seeded(t);
  const db = ['--db', dbPath];
  assert.deepEqual(json('list', ...db).map(item => [item.id, item.status]), [[2, 'dead'], [1, 'delivered']]);
  assert.equal(json('list', '--status', 'dead', ...db).length, 1);
  assert.equal(json('show', '2', ...db).reason.code, 'INVALID_PAYLOAD');
  assert.equal(json('stats', ...db).dead, 1);
  assert.deepEqual(json('rejected', ...db), []);
  assert.match(run('list', ...db).stdout, /order_2\s+1\s+order\.quantity must be/);
  assert.match(run('show', '2', ...db).stdout, /Why: INVALID_PAYLOAD/);
  assert.equal(json('replay', '2', ...db).action, 'requeued');
  assert.equal(event(2).status, 'queued');
  assert.equal(json('replay', '--dead', ...db).replayed, 0);
});

test('CLI mistakes are explained with exit codes, and never create a database', async t => {
  const { dbPath } = await seeded(t);
  const missing = run('show', '99', '--db', dbPath);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /No delivery 99/);
  assert.equal(run('replay', '99', '--db', dbPath, '--json').status, 1);
  for (const args of [['nope'], ['show'], ['show', 'abc'], ['list', '--status', 'lost'], ['list', '--what']]) {
    assert.equal(run(...args, '--db', dbPath).status, 2, args.join(' '));
  }
  const elsewhere = tempDb(t);
  assert.equal(run('list', '--db', elsewhere).status, 2);
  assert.equal(run('list', '--db', elsewhere).status, 2);
  assert.match(run('--help').stdout, /replay --dead/);
});

test('terminal control characters in a destination message do not reach the terminal', async t => {
  const { dbPath, add, store } = await queue(t);
  add(1);
  const job = store.claim({ leaseMs: 1000 });
  store.finish(job, { outcome: 'dead', reasonCode: 'DESTINATION_REJECTED', reasonDetail: 'HTTP 400: \u001b[2Jgone', errorDetail: '\u001b]0;title\u0007' });
  for (const args of [['list'], ['show', '1']]) {
    assert.doesNotMatch(run(...args, '--db', dbPath).stdout, /[\u001b\u0007]/);
  }
});

/** A minimal MCP client over stdio: newline separated JSON-RPC. */
function mcp(t, dbPath) {
  const child = spawn(process.execPath, [cli, 'mcp', '--db', dbPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  defer(t, async () => { child.kill(); await exited; });
  const waiting = new Map();
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
      const message = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      waiting.get(message.id)?.(message);
    }
  });
  let id = 0;
  const write = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method, params) => new Promise((resolve, reject) => {
    const mine = ++id;
    const timer = setTimeout(() => reject(new Error(`No answer to ${method}`)), 10_000);
    waiting.set(mine, message => { clearTimeout(timer); resolve(message); });
    write({ id: mine, method, params });
  });
  const call = async (name, args = {}) => {
    const { result, error } = await request('tools/call', { name, arguments: args });
    if (error) return { isError: true, error };
    return { isError: result.isError ?? false, data: (() => { try { return JSON.parse(result.content[0].text); } catch { return result.content[0].text; } })() };
  };
  return { request, write, call };
}

test('an agent can inspect and replay over MCP', async t => {
  const { dbPath, event } = await seeded(t);
  const client = mcp(t, dbPath);
  const hello = await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(hello.result.serverInfo.name, 'webhook-contract-repair');
  client.write({ method: 'notifications/initialized' });

  const { result } = await client.request('tools/list', {});
  assert.deepEqual(result.tools.map(tool => tool.name).sort(),
    ['get_delivery', 'get_stats', 'list_deliveries', 'list_rejected', 'replay_dead_letters', 'replay_delivery']);
  assert.equal(result.tools.find(tool => tool.name === 'get_delivery').annotations.readOnlyHint, true);
  assert.equal(result.tools.find(tool => tool.name === 'replay_delivery').annotations.readOnlyHint, false);

  assert.equal((await client.call('list_deliveries', { status: 'dead' })).data.deliveries[0].orderRef, 'order_2');
  assert.equal((await client.call('get_delivery', { id: 2 })).data.reason.code, 'INVALID_PAYLOAD');
  assert.equal((await client.call('get_stats')).data.delivered, 1);
  assert.deepEqual((await client.call('list_rejected')).data.rejected, []);
  assert.equal((await client.call('get_delivery', { id: 99 })).isError, true);
  assert.equal((await client.call('get_delivery', { id: -1 })).isError, true);
  assert.equal((await client.call('list_deliveries', { status: 'lost' })).isError, true);
  assert.equal((await client.call('replay_delivery', { id: 2 })).data.action, 'requeued');
  assert.equal(event(2).status, 'queued');
  assert.equal((await client.call('replay_dead_letters')).data.replayed, 0);
});

test('MCP without a database says so instead of creating one', async t => {
  const client = mcp(t, tempDb(t));
  await client.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  client.write({ method: 'notifications/initialized' });
  const result = await client.call('get_stats');
  assert.equal(result.isError, true);
  assert.equal(result.data.error, 'NO_DATABASE');
});
