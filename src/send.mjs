/**
 * One bounded POST to the configured destination, classified into
 * ok (2xx), retry (408, 425, 429, 5xx, timeout, unreachable) or
 * reject (everything else, redirects included).
 */
const EXCERPT_BYTES = 600;
const RETRYABLE = new Set([408, 425, 429]);

async function readExcerpt(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < EXCERPT_BYTES) {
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
  return Buffer.concat(chunks).subarray(0, EXCERPT_BYTES).toString('utf8');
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

  let excerpt = await readExcerpt(response);
  // An API that echoes request headers must not put the token in the database.
  if (token) excerpt = excerpt.replaceAll(token, '[redacted]');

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
