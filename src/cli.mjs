#!/usr/bin/env node
/** Inspect and replay deliveries from a terminal or a script. */
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { startReceiver } from './app.mjs';
import { DEFAULT_DB, loadConfig } from './config.mjs';
import { SOURCES } from './sources.mjs';
import { STATUSES, Store } from './store.mjs';
import { detail, journalEntry, summary } from './views.mjs';

const HELP = `Usage: node src/cli.mjs <command> [options]

  serve                 Run the receiver, delivery worker and dashboard
                        (webhooks on PORT, dashboard on ADMIN_PORT, loopback)
  list                  Deliveries, newest first  [--status s] [--source s] [--limit n]
  show <id>             One delivery: reason, attempts, payload
  replay <id>           Queue one delivery again
  replay --dead         Queue every dead letter again
  stats                 Counts by status, duplicates and rejections
  rejected              Requests refused at the door  [--limit n]
  mcp                   Run the MCP server on stdio

  --db <path>           Database file (default: WEBHOOK_DB, then ${DEFAULT_DB})
  --json                Machine-readable output`;

class Usage extends Error {}

// Payloads and destination messages are outside data: keep their control
// characters away from the terminal.
const clean = value => String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
const cell = (value, width) => clean(value).replace(/\s+/g, ' ').slice(0, width).padEnd(width);

function printList(events) {
  if (!events.length) return console.log('No deliveries match.');
  console.log(`${cell('ID', 5)} ${cell('STATUS', 10)} ${cell('SOURCE', 8)} ${cell('ORDER', 18)} ${cell('TRIES', 5)} REASON`);
  for (const event of events) {
    console.log(`${cell(event.id, 5)} ${cell(event.status, 10)} ${cell(event.source, 8)} ${cell(event.orderRef ?? event.eventKey, 18)} ${cell(event.attempts, 5)} ${clean(event.reason?.message)}`);
  }
}

function printDetail(event) {
  console.log(clean(`Delivery ${event.id}: ${event.orderRef ?? event.eventKey} (${event.sourceLabel}) is ${event.status}`));
  if (event.reason) console.log(clean(`Why: ${event.reason.code}. ${event.reason.message}`));
  if (event.hint) console.log(event.hint);
  console.log('\nAttempts');
  if (!event.attemptLog.length) console.log('  none yet');
  for (const attempt of event.attemptLog) {
    console.log(clean(`  ${attempt.number}. ${attempt.startedAt}  ${attempt.outcome}  ${attempt.statusCode ?? attempt.errorCode ?? ''}  mapping ${attempt.mapping ?? 'none'}`));
    if (attempt.errorDetail) console.log(clean(`     ${attempt.errorDetail}`));
  }
  console.log(`\nIdempotency key: ${clean(event.idempotencyKey)}\nStored payload:`);
  console.log(clean(JSON.stringify(event.payload, null, 2)));
}

function printStats(stats) {
  for (const status of STATUSES) console.log(`${status.padEnd(12)} ${stats[status]}`);
  console.log(`duplicates   ${stats.journal.duplicate}\nrejected     ${stats.journal.rejected}\nconflicts    ${stats.journal.conflict}`);
}

const integer = (value, fallback, name) => {
  if (value === undefined) return fallback;
  if (!/^\d{1,9}$/.test(value) || Number(value) < 1) throw new Usage(`${name} must be a positive whole number`);
  return Number(value);
};

async function serve(dbPath) {
  const config = loadConfig();
  const receiver = await startReceiver({ config: { ...config, dbPath } });
  for (const id of Object.keys(SOURCES).filter(name => config.secrets[name].length)) console.log(`Webhooks:  ${receiver.hooksUrl}/hooks/${id}`);
  console.log(`Dashboard: ${receiver.url} (this machine only)`);
  const stop = () => receiver.close().then(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

export async function run(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        db: { type: 'string' }, json: { type: 'boolean' }, status: { type: 'string' }, source: { type: 'string' },
        limit: { type: 'string' }, dead: { type: 'boolean' }, help: { type: 'boolean', short: 'h' }
      }
    });
  } catch (error) {
    throw new Usage(error.message);
  }
  const { values, positionals: [command, argument] } = parsed;
  if (values.help || !command || command === 'help') return console.log(HELP);

  const dbPath = values.db ?? process.env.WEBHOOK_DB ?? DEFAULT_DB;
  if (command === 'serve') return serve(dbPath);
  if (command === 'mcp') return (await import('./mcp.mjs')).serve(dbPath);
  if (!['list', 'show', 'replay', 'stats', 'rejected'].includes(command)) throw new Usage(`Unknown command: ${command}`);

  if (values.status && !STATUSES.includes(values.status)) throw new Usage(`--status must be one of ${STATUSES.join(', ')}`);
  if (values.source && !Object.hasOwn(SOURCES, values.source)) throw new Usage(`--source must be one of ${Object.keys(SOURCES).join(', ')}`);
  const limit = integer(values.limit, 50, '--limit');
  const needsId = command === 'show' || (command === 'replay' && !values.dead);
  const id = needsId ? integer(argument, undefined, '<id>') : undefined;
  if (needsId && id === undefined) throw new Usage(`${command} needs a delivery id`);
  if (!existsSync(dbPath)) throw new Usage(`No database at ${dbPath}. Start the receiver first, or pass --db.`);

  const store = new Store(dbPath);
  const output = (data, print) => (values.json ? console.log(JSON.stringify(data, null, 2)) : print(data));
  try {
    if (command === 'list') {
      output(store.list({ status: values.status, source: values.source, limit }).map(summary), printList);
    } else if (command === 'stats') {
      output(store.stats(), printStats);
    } else if (command === 'rejected') {
      output(store.journal({ outcomes: ['rejected', 'conflict'], limit }).map(journalEntry), entries => {
        if (!entries.length) return console.log('Nothing has been rejected.');
        for (const entry of entries) console.log(clean(`${entry.at}  ${entry.source.padEnd(8)} ${entry.code ?? 'EVENT_CONTENT_CONFLICT'}  ${entry.bytes} bytes`));
      });
    } else if (command === 'show') {
      const record = store.get(id);
      if (!record) {
        output({ ok: false, code: 'NOT_FOUND' }, () => console.error(`No delivery ${id}.`));
        process.exitCode = 1;
      } else {
        output(detail(record), printDetail);
      }
    } else if (values.dead) {
      output({ ok: true, replayed: store.replayDead() }, result => console.log(`Queued ${result.replayed} dead letter(s) again. A running receiver delivers them.`));
    } else {
      const result = store.replay(id);
      output(result, () => (result.ok
        ? console.log(`Delivery ${id} queued again. A running receiver delivers it.`)
        : console.error(result.code === 'IN_FLIGHT' ? `Delivery ${id} is being sent right now.` : `No delivery ${id}.`)));
      if (!result.ok) process.exitCode = 1;
    }
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Usage ? `${error.message}\n\n${HELP}` : `Error: ${error.message}`);
    process.exitCode = error instanceof Usage ? 2 : 1;
  });
}
