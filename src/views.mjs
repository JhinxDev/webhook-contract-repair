/** One shape for a delivery, shared by the REST API, the CLI and the MCP server. */
import { SOURCES, identify } from './sources.mjs';

const iso = ms => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

const HINTS = {
  INVALID_PAYLOAD: 'The order does not match the contract, so nothing was sent. Fix the sender or teach the mapping the new shape, then replay.',
  DESTINATION_REJECTED: 'The destination refused this request and would refuse it again. Fix the mapping or the destination, then replay: the stored original is mapped again by the code running at that time.',
  DESTINATION_UNAVAILABLE: 'The destination was down or too slow. Nothing is lost: the signed original is stored.',
  INTERRUPTED: 'The receiver stopped while delivering. The same idempotency key is sent again, so a destination that already applied it can say so.',
  MAPPING_ERROR: 'The mapping code crashed on this payload. Fix the code, then replay.'
};

const parseJson = text => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

export function summary(row) {
  return {
    id: row.id,
    source: row.source,
    sourceLabel: SOURCES[row.source]?.label ?? row.source,
    orderRef: row.order_ref,
    eventKey: row.event_key,
    status: row.status,
    attempts: row.total_attempts,
    duplicates: row.duplicates,
    replays: row.replays,
    receivedAt: iso(row.received_at),
    deliveredAt: iso(row.delivered_at),
    nextAttemptAt: iso(row.next_attempt_at),
    reason: row.reason_code ? { code: row.reason_code, message: row.reason_detail } : null
  };
}

export function journalEntry(row) {
  return {
    at: iso(row.at),
    kind: row.kind ?? 'receipt',
    outcome: row.outcome,
    code: row.code,
    detail: row.detail,
    source: row.source,
    sourceLabel: SOURCES[row.source]?.label ?? row.source,
    eventId: row.event_id,
    orderRef: row.order_ref ?? null,
    statusCode: row.status_code ?? null,
    attempt: row.number ?? null,
    mapping: row.mapping ?? null,
    bytes: row.bytes,
    seq: row.seq ?? row.id
  };
}

/** What the current mapping would send now, without sending it. */
function preview(event, resolveMapping) {
  const { envelope } = identify(event.source, JSON.parse(event.body.toString('utf8')), event.body);
  const mapping = resolveMapping(event.source);
  try {
    return { mapping: mapping.version, output: JSON.parse(JSON.stringify(mapping.map(envelope))) };
  } catch (error) {
    return { mapping: mapping.version, problems: error.problems ?? [{ message: 'The mapping code threw an error.' }] };
  }
}

export function detail({ event, attempts, journal }, { resolveMapping } = {}) {
  return {
    ...summary(event),
    signatureScheme: SOURCES[event.source]?.scheme,
    idempotencyKey: `${event.source}:${event.event_key}`,
    hint: event.reason_code ? HINTS[event.reason_code] ?? null : null,
    payload: parseJson(event.body.toString('utf8')),
    attemptLog: attempts.map(attempt => ({
      number: attempt.number,
      trigger: attempt.trigger,
      outcome: attempt.outcome,
      startedAt: iso(attempt.started_at),
      finishedAt: iso(attempt.finished_at),
      mapping: attempt.mapping,
      request: attempt.request_body === null ? null : parseJson(attempt.request_body),
      statusCode: attempt.status_code,
      response: attempt.response_excerpt ? parseJson(attempt.response_excerpt) : null,
      errorCode: attempt.error_code,
      errorDetail: attempt.error_detail,
      nextRetryAt: iso(attempt.next_retry_at)
    })),
    journal: journal.map(row => ({ at: iso(row.at), outcome: row.outcome, code: row.code, detail: row.detail })),
    preview: resolveMapping && event.status !== 'delivered' ? preview(event, resolveMapping) : null
  };
}
