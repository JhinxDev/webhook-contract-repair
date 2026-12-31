import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { signPayload, verifySignature } from '../src/signatures.mjs';
import { randomHex } from './helpers.mjs';

const secret = randomHex();
const rawBody = Buffer.from('{"order":{"id":"order_1","note":"é ✓"}}');
const now = 1_800_000_000_000;
const timestamp = now / 1000;
const check = (scheme, headers, extra = {}) => verifySignature({ scheme, headers, rawBody, secrets: [secret], now, ...extra });
const signed = (scheme, extra = {}) => signPayload({ scheme, secret, rawBody, timestamp, ...extra });
const hex = text => createHmac('sha256', secret).update(text).digest('hex');

test('each scheme signs what its documentation says it signs', () => {
  assert.equal(signed('github')['x-hub-signature-256'], `sha256=${hex(rawBody)}`);
  const content = Buffer.concat([Buffer.from(`${timestamp}.`), rawBody]);
  assert.equal(signed('stripe')['stripe-signature'], `t=${timestamp},v1=${hex(content)}`);
  assert.deepEqual(signed('hmac'), { 'x-webhook-timestamp': String(timestamp), 'x-webhook-signature': `v1=${hex(content)}` });
});

for (const scheme of ['hmac', 'stripe', 'github']) {
  test(`${scheme}: accepts a genuine request and refuses a changed body or wrong secret`, () => {
    assert.deepEqual(check(scheme, signed(scheme)), { ok: true });
    assert.equal(verifySignature({ scheme, headers: signed(scheme), rawBody: Buffer.from(rawBody.toString().replace('order_1', 'order_2')), secrets: [secret], now }).code, 'SIGNATURE_MISMATCH');
    assert.equal(check(scheme, signed(scheme, { secret: randomHex() })).code, 'SIGNATURE_MISMATCH');
    assert.equal(check(scheme, signed(scheme), { secrets: [] }).code, 'SIGNATURE_MISMATCH');
  });

  test(`${scheme}: refuses missing and malformed headers without throwing`, () => {
    assert.equal(check(scheme, {}).code, 'MISSING_SIGNATURE');
    const name = Object.keys(signed(scheme)).at(-1);
    for (const bad of ['nonsense', 'v1=abc', 'sha256=zz', `sha256=${'a'.repeat(63)}`, `t=1,v1=${'g'.repeat(64)}`, 'x'.repeat(2000)]) {
      const result = check(scheme, { ...signed(scheme), [name]: bad });
      assert.equal(result.ok, false);
      assert.match(result.code, /MALFORMED_SIGNATURE|MISSING_SIGNATURE/);
    }
  });
}

for (const scheme of ['hmac', 'stripe']) {
  test(`${scheme}: the timestamp must be inside the tolerance, past or future`, () => {
    for (const [offset, ok] of [[-300, true], [300, true], [-301, false], [301, false], [-3600, false]]) {
      const result = check(scheme, signed(scheme, { timestamp: timestamp + offset }));
      assert.equal(result.ok, ok, `offset ${offset}`);
      if (!ok) assert.equal(result.code, 'TIMESTAMP_OUT_OF_TOLERANCE');
    }
    assert.equal(check(scheme, signed(scheme, { timestamp: timestamp - 100 }), { toleranceSeconds: 60 }).code, 'TIMESTAMP_OUT_OF_TOLERANCE');
  });

  test(`${scheme}: moving the timestamp forward breaks the signature`, () => {
    const headers = signed(scheme, { timestamp: timestamp - 3600 });
    const name = scheme === 'stripe' ? 'stripe-signature' : 'x-webhook-timestamp';
    headers[name] = headers[name].replace(String(timestamp - 3600), String(timestamp));
    assert.equal(check(scheme, headers).code, 'SIGNATURE_MISMATCH');
  });
}

test('the previous secret still works while rotating, and extra signatures are tolerated', () => {
  const retired = randomHex();
  const previous = signed('stripe', { secret: retired });
  assert.equal(check('stripe', previous, { secrets: [secret, retired] }).ok, true);
  const two = `${signed('stripe')['stripe-signature']},v1=${'0'.repeat(64)},v0=ignored`;
  assert.equal(check('stripe', { 'stripe-signature': two }).ok, true);
});

test('an unknown scheme is a programming error, never a pass', () => {
  assert.throws(() => check('none', {}), /UNKNOWN_SCHEME/);
});
