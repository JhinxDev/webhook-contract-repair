/**
 * One bounded POST to the configured destination, classified into
 * ok (2xx), retry (408, 425, 429, 5xx, timeout, unreachable) or
 * reject (everything else, redirects included).
 */
const EXCERPT_BYTES = 600;
const RETRYABLE = new Set([408, 425, 429]);
const WITHHELD = '[response withheld: it may contain the destination token]';
/** A shorter match with the token's start, at the very end of an answer, is ordinary text. */
const PARTIAL_LENGTH = 4;
/** This much of the token in another spelling means the answer cannot be kept. */
const TELLING_LENGTH = 8;

/** At least `limit` bytes of the answer, or all of it. */
async function readStart(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // The status line already arrived; a broken body does not change the outcome.
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** The text with any depth of JSON escaping taken off. Only used to check, never stored. */
function unmask(text) {
  let previous;
  do {
    previous = text;
    text = text.replace(/\\+u([0-9a-fA-F]{4})/g, (all, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  } while (text !== previous);
  // A cut-off escape at the end would hide the partial token before it.
  return text.replace(/\\+(u[0-9a-fA-F]{0,3})?$/, '').replaceAll('\\', '');
}

/** Could the text still give the token away: all of it, or a long start of it at the end? */
function mayShow(text, token) {
  const shown = unmask(text);
  const secret = unmask(token);
  if (shown.includes(secret)) return true;
  for (let length = Math.min(TELLING_LENGTH, secret.length); length < secret.length; length++) {
    if (shown.endsWith(secret.slice(0, length))) return true;
  }
  return false;
}

/**
 * What is kept of an answer. An API that echoes request headers must not put the
 * token in the database: redact before the cut (a token across the limit would
 * survive in part), drop a partial echo at the end, and if some other spelling
 * of it could remain, keep none of the answer.
 */
function excerptOf(text, token) {
  const cut = value => Buffer.from(value).subarray(0, EXCERPT_BYTES).toString('utf8').replace(/\uFFFD+$/, '');
  if (!token) return cut(text);
  let excerpt = cut(text.replaceAll(token, '[redacted]').replaceAll(JSON.stringify(token).slice(1, -1), '[redacted]'));
  for (let length = token.length - 1; length >= PARTIAL_LENGTH; length--) {
    if (excerpt.endsWith(token.slice(0, length))) {
      excerpt = excerpt.slice(0, -length);
      break;
    }
  }
  return mayShow(excerpt, token) ? WITHHELD : excerpt;
}

function retryAfterMs(header, now = Date.now()) {
  if (!header) return 0;
  const wait = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(wait) && wait > 0 ? wait : 0;
}

export async function send({ url, token, body, headers = {}, timeoutMs }) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    return error?.name === 'TimeoutError'
      ? { kind: 'retry', errorCode: 'TIMEOUT', detail: `No answer within ${timeoutMs} ms` }
      : { kind: 'retry', errorCode: 'UNREACHABLE', detail: 'Could not connect to the destination' };
  }

  // Read far enough past the limit to see a whole token that starts before it.
  const limit = EXCERPT_BYTES + (token ? Buffer.byteLength(JSON.stringify(token)) : 0);
  const excerpt = excerptOf(await readStart(response, limit), token);

  const { status } = response;
  if (status >= 200 && status < 300) return { kind: 'ok', statusCode: status, excerpt };
  const retry = RETRYABLE.has(status) || status >= 500;
  return {
    kind: retry ? 'retry' : 'reject',
    statusCode: status,
    excerpt,
    errorCode: `HTTP_${status}`,
    detail: `HTTP ${status}${message(excerpt)}`,
    retryAfterMs: retry ? retryAfterMs(response.headers.get('retry-after')) : 0
  };
}

/** Surface a JSON error message when the destination sends one. */
function message(excerpt) {
  try {
    const { message: text } = JSON.parse(excerpt);
    return typeof text === 'string' && text ? `: ${text.slice(0, 200)}` : '';
  } catch {
    return '';
  }
}
