/**
 * The durable inbox and queue, on Node's built-in SQLite.
 *
 * Every state change is one transaction. `synchronous = FULL` means a commit is
 * on disk before the receiver answers 202, and WAL lets the CLI and MCP server
 * read while the receiver writes.
 */
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const STATUSES = Object.freeze(['queued', 'delivering', 'retrying', 'delivered', 'dead']);
const SCHEMA_VERSION = 1;

const SCHEMA = `
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    source TEXT NOT NULL,
    event_key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    order_ref TEXT,
    body BLOB NOT NULL,
    received_at INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('queued', 'delivering', 'retrying', 'delivered', 'dead')),
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER,
    next_trigger TEXT NOT NULL DEFAULT 'auto',
    lease_token TEXT,
    lease_until INTEGER,
    delivered_at INTEGER,
    replays INTEGER NOT NULL DEFAULT 0,
    reason_code TEXT,
    reason_detail TEXT,
    UNIQUE (source, event_key)
  );
  CREATE INDEX events_due ON events (status, next_attempt_at);
  CREATE TABLE attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER NOT NULL REFERENCES events (id),
    number INTEGER NOT NULL,
    trigger TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    mapping TEXT,
    request_body TEXT,
    status_code INTEGER,
    response_excerpt TEXT,
    outcome TEXT NOT NULL CHECK (outcome IN ('in_flight', 'delivered', 'retry', 'dead', 'interrupted')),
    error_code TEXT,
    error_detail TEXT,
    next_retry_at INTEGER
  );
  CREATE INDEX attempts_event ON attempts (event_id);
  CREATE TABLE journal (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id INTEGER REFERENCES events (id),
    source TEXT NOT NULL,
    at INTEGER NOT NULL,
    outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'duplicate', 'conflict', 'rejected', 'replayed', 'note')),
    code TEXT,
    detail TEXT,
    bytes INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX journal_event ON journal (event_id);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const plain = row => (row ? { ...row } : null);
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export class Store {
  #db;
  #clock;
  #checkpoint;
  #rejectedLimit;

  /**
   * @param {string} path database file, or ':memory:'
   * @param {{ clock?: () => number, rejectedLimit?: number, checkpoint?: (phase: string) => void }} [options]
   *   `checkpoint` is a fault-injection seam for crash tests.
   */
  constructor(path, { clock = Date.now, rejectedLimit = 500, checkpoint = () => {} } = {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#clock = clock;
    this.#checkpoint = checkpoint;
    this.#rejectedLimit = rejectedLimit;
    this.#db = new DatabaseSync(path);
    try {
      this.#open();
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  #open() {
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
    // Refuse someone else's database before changing anything in it. One
    // statement, so another process creating the schema cannot split the answer.
    const found = this.#get(`SELECT (SELECT user_version FROM pragma_user_version) AS version,
      (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table') AS tables`);
    if (found.version !== SCHEMA_VERSION && (found.version !== 0 || found.tables !== 0)) {
      throw new Error('INCOMPATIBLE_DATABASE: not created by this version; point WEBHOOK_DB at a new file');
    }
    // Switching to WAL does not wait on the busy timeout when processes race to
    // create the file, so retry it briefly.
    for (let tries = 0; ; tries += 1) {
      try {
        this.#db.exec('PRAGMA journal_mode = WAL');
        break;
      } catch (error) {
        if (tries >= 50) throw error;
        sleepSync(20);
      }
    }
    this.#tx(() => {
      // Checked again under the write lock: another process may have just created it.
      if (this.#db.prepare('PRAGMA user_version').get().user_version === SCHEMA_VERSION) return;
      this.#db.exec(SCHEMA);
      this.#db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
  }

  /** A write transaction takes the lock up front; a read one does not take it at all. */
  #tx(action, begin = 'BEGIN IMMEDIATE') {
    this.#db.exec(begin);
    try {
      const result = action();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #run(sql, ...values) { return this.#db.prepare(sql).run(...values); }
  #get(sql, ...values) { return plain(this.#db.prepare(sql).get(...values)); }
  #all(sql, ...values) { return this.#db.prepare(sql).all(...values).map(plain); }

  #log(eventId, source, outcome, { code = null, detail = null, bytes = 0 } = {}) {
    this.#run('INSERT INTO journal (event_id, source, at, outcome, code, detail, bytes) VALUES (?, ?, ?, ?, ?, ?, ?)',
      eventId, source, this.#clock(), outcome, code, detail, bytes);
  }

  /**
   * Save an authentic delivery. Returns only after the commit, so a 202 built
   * from the result is a promise the disk can keep.
   * @returns {{ outcome: 'accepted' | 'duplicate' | 'conflict', id: number, status: string }}
   */
  ingest({ source, eventKey, fingerprint, orderRef, rawBody }) {
    const result = this.#tx(() => {
      const now = this.#clock();
      const existing = this.#get('SELECT id, fingerprint, status FROM events WHERE source = ? AND event_key = ?', source, eventKey);
      let id = existing?.id;
      let outcome = 'accepted';
      if (existing) {
        outcome = existing.fingerprint === fingerprint ? 'duplicate' : 'conflict';
      } else {
        id = Number(this.#run(
          `INSERT INTO events (source, event_key, fingerprint, order_ref, body, received_at, status, next_attempt_at)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)`,
          source, eventKey, fingerprint, orderRef, rawBody, now, now).lastInsertRowid);
      }
      this.#log(id, source, outcome, { bytes: rawBody.length });
      this.#checkpoint('before-receipt-commit');
      return { outcome, id, status: existing?.status ?? 'queued' };
    });
    this.#checkpoint('after-receipt-commit');
    return result;
  }

  /** Record a refused request: metadata only, and only the newest ones are kept. */
  reject({ source, code, bytes = 0 }) {
    this.#tx(() => {
      this.#log(null, source, 'rejected', { code, bytes });
      this.#run(`DELETE FROM journal WHERE outcome = 'rejected' AND id <= (
        SELECT id FROM journal WHERE outcome = 'rejected' ORDER BY id DESC LIMIT 1 OFFSET ?)`, this.#rejectedLimit);
    });
  }

  note(source, detail) {
    this.#tx(() => this.#log(null, source, 'note', { detail }));
  }

  /** Take one due event under a lease and open its attempt record. */
  claim({ leaseMs }) {
    return this.#tx(() => {
      const now = this.#clock();
      const event = this.#get(`SELECT * FROM events WHERE status IN ('queued', 'retrying') AND next_attempt_at <= ?
        ORDER BY next_attempt_at, id LIMIT 1`, now);
      if (!event) return null;
      const token = randomUUID();
      this.#run(`UPDATE events SET status = 'delivering', attempts = attempts + 1, lease_token = ?, lease_until = ?,
        next_attempt_at = NULL, next_trigger = 'auto' WHERE id = ?`, token, now + leaseMs, event.id);
      const number = this.#get('SELECT COUNT(*) + 1 AS n FROM attempts WHERE event_id = ?', event.id).n;
      const attemptId = Number(this.#run(
        "INSERT INTO attempts (event_id, number, trigger, started_at, outcome) VALUES (?, ?, ?, ?, 'in_flight')",
        event.id, number, event.next_trigger, now).lastInsertRowid);
      return {
        id: event.id, source: event.source, eventKey: event.event_key, body: Buffer.from(event.body),
        attempt: event.attempts + 1, number, attemptId, token
      };
    });
  }

  /** Written before the request leaves, so a crash still shows what was sent. */
  recordRequest(attemptId, { mapping, requestBody }) {
    this.#tx(() => this.#run("UPDATE attempts SET mapping = ?, request_body = ? WHERE id = ? AND outcome = 'in_flight'",
      mapping, requestBody, attemptId));
  }

  /**
   * Close an attempt. A success is proof and always counts. A failure counts
   * only if this worker still holds the lease.
   */
  finish(job, { outcome, mapping = null, statusCode = null, excerpt = null, errorCode = null, errorDetail = null,
    reasonCode = null, reasonDetail = null, nextAttemptAt = null }) {
    this.#tx(() => {
      const now = this.#clock();
      const event = this.#get('SELECT status, lease_token FROM events WHERE id = ?', job.id);
      const owns = event.status === 'delivering' && event.lease_token === job.token;
      if (!owns && outcome !== 'delivered') return;
      this.#run(`UPDATE attempts SET finished_at = ?, mapping = COALESCE(?, mapping), status_code = ?, response_excerpt = ?,
        outcome = ?, error_code = ?, error_detail = ?, next_retry_at = ? WHERE id = ?`,
        now, mapping, statusCode, excerpt, outcome, errorCode, errorDetail, nextAttemptAt, job.attemptId);
      if (outcome === 'delivered') {
        this.#run(`UPDATE events SET status = 'delivered', delivered_at = ?, next_attempt_at = NULL, lease_token = NULL,
          lease_until = NULL, reason_code = NULL, reason_detail = NULL WHERE id = ? AND status <> 'delivered'`, now, job.id);
      } else {
        this.#run(`UPDATE events SET status = ?, next_attempt_at = ?, lease_token = NULL, lease_until = NULL,
          reason_code = ?, reason_detail = ? WHERE id = ?`,
          outcome === 'retry' ? 'retrying' : 'dead', nextAttemptAt, reasonCode, reasonDetail, job.id);
      }
    });
  }

  /**
   * Put back work whose worker died mid delivery. The interrupted attempt still
   * counts, so an event that keeps killing the process ends in the dead letter.
   */
  recover({ maxAttempts }) {
    const expired = () => this.#all("SELECT id, attempts FROM events WHERE status = 'delivering' AND lease_until <= ?", this.#clock());
    if (expired().length === 0) return 0;
    return this.#tx(() => {
      const now = this.#clock();
      const stale = expired();
      const detail = 'The receiver stopped while this attempt was in flight. The destination may or may not have applied it.';
      for (const event of stale) {
        const exhausted = event.attempts >= maxAttempts;
        this.#run(`UPDATE attempts SET outcome = 'interrupted', finished_at = ?, error_code = 'INTERRUPTED', error_detail = ?
          WHERE event_id = ? AND outcome = 'in_flight'`, now, detail, event.id);
        this.#run(`UPDATE events SET status = ?, next_attempt_at = ?, lease_token = NULL, lease_until = NULL,
          reason_code = 'INTERRUPTED', reason_detail = ? WHERE id = ?`,
          exhausted ? 'dead' : 'retrying', exhausted ? null : now, detail, event.id);
      }
      return stale.length;
    });
  }

  #requeue(event) {
    this.#run(`UPDATE events SET status = 'queued', attempts = 0, next_attempt_at = ?, next_trigger = 'replay',
      replays = replays + 1, delivered_at = NULL, reason_code = NULL, reason_detail = NULL WHERE id = ?`,
      this.#clock(), event.id);
    this.#log(event.id, event.source, 'replayed');
  }

  /**
   * Queue an event again. Dead and delivered events start a fresh retry budget;
   * waiting ones are just brought forward.
   */
  replay(id) {
    return this.#tx(() => {
      const event = this.#get('SELECT id, source, status FROM events WHERE id = ?', id);
      if (!event) return { ok: false, code: 'NOT_FOUND' };
      if (event.status === 'delivering') return { ok: false, code: 'IN_FLIGHT' };
      if (event.status === 'queued' || event.status === 'retrying') {
        this.#run("UPDATE events SET next_attempt_at = ?, next_trigger = 'replay' WHERE id = ?", this.#clock(), id);
        return { ok: true, id, action: 'brought_forward', previousStatus: event.status };
      }
      this.#requeue(event);
      return { ok: true, id, action: 'requeued', previousStatus: event.status };
    });
  }

  replayDead() {
    return this.#tx(() => {
      const dead = this.#all("SELECT id, source FROM events WHERE status = 'dead' ORDER BY id");
      for (const event of dead) this.#requeue(event);
      return dead.length;
    });
  }

  list({ status, source, limit = 100, before } = {}) {
    const where = [];
    const values = [];
    if (status) { where.push('e.status = ?'); values.push(status); }
    if (source) { where.push('e.source = ?'); values.push(source); }
    if (before) { where.push('e.id < ?'); values.push(before); }
    return this.#all(`SELECT e.id, e.source, e.event_key, e.order_ref, e.status, e.replays, e.received_at, e.delivered_at,
        e.next_attempt_at, e.reason_code, e.reason_detail,
        (SELECT COUNT(*) FROM attempts a WHERE a.event_id = e.id) AS total_attempts,
        (SELECT COUNT(*) FROM journal j WHERE j.event_id = e.id AND j.outcome = 'duplicate') AS duplicates
      FROM events e ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY e.id DESC LIMIT ?`, ...values, limit);
  }

  get(id) {
    // One read transaction: the event and its history always agree.
    return this.#tx(() => {
      const event = this.#get(`SELECT e.*,
          (SELECT COUNT(*) FROM attempts a WHERE a.event_id = e.id) AS total_attempts,
          (SELECT COUNT(*) FROM journal j WHERE j.event_id = e.id AND j.outcome = 'duplicate') AS duplicates
        FROM events e WHERE e.id = ?`, id);
      if (!event) return null;
      return {
        event: { ...event, body: Buffer.from(event.body) },
        attempts: this.#all('SELECT * FROM attempts WHERE event_id = ? ORDER BY id', id),
        journal: this.#all('SELECT * FROM journal WHERE event_id = ? ORDER BY id', id)
      };
    }, 'BEGIN');
  }

  stats() {
    const counts = Object.fromEntries(STATUSES.map(status => [status, 0]));
    for (const row of this.#all('SELECT status, COUNT(*) AS n FROM events GROUP BY status')) counts[row.status] = row.n;
    const journal = { accepted: 0, duplicate: 0, conflict: 0, rejected: 0, replayed: 0, note: 0 };
    for (const row of this.#all('SELECT outcome, COUNT(*) AS n FROM journal GROUP BY outcome')) journal[row.outcome] = row.n;
    return { total: Object.values(counts).reduce((sum, n) => sum + n, 0), ...counts, journal };
  }

  /** The newest finished attempt that reached the network, for destination health. */
  lastDelivery() {
    return this.#get(`SELECT finished_at, status_code, error_code FROM attempts
      WHERE status_code IS NOT NULL OR error_code IN ('TIMEOUT', 'UNREACHABLE') ORDER BY finished_at DESC, id DESC LIMIT 1`);
  }

  journal({ outcomes, limit = 100 } = {}) {
    const filter = outcomes?.length ? `WHERE j.outcome IN (${outcomes.map(() => '?').join(', ')})` : '';
    return this.#all(`SELECT j.*, e.order_ref, e.event_key FROM journal j LEFT JOIN events e ON e.id = j.event_id
      ${filter} ORDER BY j.id DESC LIMIT ?`, ...(outcomes ?? []), limit);
  }

  /** Receipts and finished attempts in one time-ordered feed. */
  activity({ limit = 60 } = {}) {
    return this.#all(`SELECT * FROM (
        SELECT j.at, 'receipt' AS kind, j.outcome, j.code, j.detail, j.source, j.event_id, e.order_ref,
          NULL AS status_code, NULL AS number, NULL AS mapping, j.id AS seq
        FROM journal j LEFT JOIN events e ON e.id = j.event_id
        UNION ALL
        SELECT a.finished_at, 'attempt', a.outcome, a.error_code, a.error_detail, e.source, e.id, e.order_ref,
          a.status_code, a.number, a.mapping, a.id
        FROM attempts a JOIN events e ON e.id = a.event_id WHERE a.finished_at IS NOT NULL
      ) ORDER BY at DESC, kind, seq DESC LIMIT ?`, limit);
  }

  setting(key) { return this.#get('SELECT value FROM settings WHERE key = ?', key)?.value ?? null; }

  setSetting(key, value) {
    this.#tx(() => this.#run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value));
  }

  close() { this.#db.close(); }
}
