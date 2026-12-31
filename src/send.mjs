/**
 * One bounded POST to the configured destination, classified into
 * ok (2xx), retry (408, 425, 429, 5xx, timeout, unreachable) or
 * reject (everything else, redirects included).
 */
const EXCERPT_BYTES = 600;
const RETRYABLE = new Set([408, 425, 429]);
/** A JSON encoder can write one character of the token in up to six bytes (\u003d). */
const ESCAPED_BYTES = 6;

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

/** The text as JSON would read it ("\/" is "/"), with the place each character came from. */
function unescapeJson(text) {
  let plain = '';
  const at = [];
  for (const match of text.matchAll(/\\u([0-9a-fA-F]{4})|\\(["\\/])|[\s\S]/g)) {
    at.push(match.index);
    plain += match[1] ? String.fromCharCode(Number.parseInt(match[1], 16)) : match[2] ?? match[0];
  }
  at.push(text.length);
  return { plain, at };
}

/** Replace every whole echo of the token, in any JSON spelling. */
function redact(text, token) {
  const raw = text.replaceAll(token, '[redacted]');
  const { plain, at } = unescapeJson(raw);
  let clean = '';
  let kept = 0;
  for (let found = plain.indexOf(token); found >= 0; found = plain.indexOf(token, found + token.length)) {
    clean += `${raw.slice(kept, at[found])}[redacted]`;
    kept = at[found + token.length];
  }
  return clean + raw.slice(kept);
}

/**
 * What is kept of an answer. An API that echoes request headers must not put the
 * token in the database, so it is redacted before the cut (a token across the
 * limit would survive in part), and a partial echo at the very end goes too.
 */
function excerptOf(text, token) {
  const safe = token ? redact(text, token) : text;
  let excerpt = Buffer.from(safe).subarray(0, EXCERPT_BYTES).toString('utf8').replace(/\uFFFD+$/, '');
  if (!token) return excerpt;
  excerpt = excerpt.replace(/\\(u[0-9a-fA-F]{0,3})?$/, '');
  const { plain, at } = unescapeJson(excerpt);
  for (let length = token.length - 1; length > 0; length--) {
    if (plain.endsWith(token.slice(0, length))) return excerpt.slice(0, at[plain.length - length]);
  }
  return excerpt;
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
  const limit = EXCERPT_BYTES + (token ? Buffer.byteLength(token) * ESCAPED_BYTES : 0);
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
