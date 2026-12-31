import test from 'node:test';
import assert from 'node:assert/strict';
import { payload as example, brokenMap } from '../fixtures/payload.mjs';
import { destinationProblem, validDestination } from '../fixtures/destination.mjs';
import { mapOrder, validateOrder } from '../src/map-order.mjs';
import { identify, tooDeep } from '../src/sources.mjs';

const expected = { eventId: 'evt_demo_01', orderId: 'order_demo_01', quantity: 2, unitPriceCents: 1995, currency: 'CAD' };
const withOrder = changes => {
  const input = structuredClone(example);
  Object.assign(input.body.order, changes);
  return input;
};

test('the original bug: the broken mapping reads the wrong level and sends an empty object', () => {
  assert.equal(JSON.stringify(brokenMap(example)), '{}');
  assert.equal(validDestination(JSON.parse(JSON.stringify(brokenMap(example)))), false);
  assert.match(destinationProblem({}), /^Missing eventId, orderId, quantity, unitPriceCents, currency\.$/);
});

test('the repair matches the destination contract exactly', () => {
  assert.deepEqual(mapOrder(example), expected);
  assert.equal(validDestination(mapOrder(example)), true);
  assert.deepEqual(mapOrder(withOrder({ quantity: 2 })), expected);
});

test('money becomes exact integer cents without floating point', () => {
  for (const [price, cents] of [['0.29', 29], ['0.00', 0], ['999999.99', 99999999]]) {
    assert.equal(mapOrder(withOrder({ unit_price: price })).unitPriceCents, cents);
  }
});

test('personal and internal fields never reach the destination, and the source is untouched', () => {
  const input = structuredClone(example);
  const before = JSON.stringify(input);
  assert.doesNotMatch(JSON.stringify(mapOrder(input)), /email|internal_note|synthetic@/);
  assert.equal(JSON.stringify(input), before);
});

test('bad envelopes, ids, quantities, prices and currencies are refused with stable codes', () => {
  for (const value of [null, 'text', 1, [], {}, { body: {} }, { body: [] }, { body: { order: [] } }]) {
    assert.throws(() => mapOrder(value), /INVALID_ENVELOPE/);
  }
  for (const id of ['', 'x'.repeat(65), '../orders', 123, undefined]) assert.throws(() => mapOrder(withOrder({ id })), /INVALID_ID/);
  for (const quantity of ['2x', '1.5', '', 0, -1, 1001, 1.5, null, true]) {
    assert.throws(() => mapOrder(withOrder({ quantity })), /INVALID_QUANTITY/);
  }
  for (const unit_price of ['19,95', '$19.95', '1.999', '-1.00', '1e2', 19.95, null]) {
    assert.throws(() => mapOrder(withOrder({ unit_price })), /INVALID_PRICE/);
  }
  assert.throws(() => mapOrder(withOrder({ currency: 'USD' })), /UNSUPPORTED_CURRENCY/);
});

test('every problem is reported at once, without echoing the values', () => {
  const problems = validateOrder(withOrder({ quantity: 'two-secret', unit_price: 19.5 }));
  assert.deepEqual(problems.map(problem => problem.field), ['order.quantity', 'order.unit_price']);
  assert.match(problems[0].message, /whole number from 1 to 1000; received a string/);
  assert.doesNotMatch(JSON.stringify(problems), /two-secret|19\.5/);
});

test('each source finds the event id and the order where its sender puts them', () => {
  const raw = body => Buffer.from(JSON.stringify(body));
  const { order: details } = example.body;
  const shop = identify('shop', example.body, raw(example.body));
  const stripe = identify('stripe', { id: 'evt_9', data: { object: details } }, raw({}));
  const github = identify('github', { order: details }, raw({ order: details }));
  assert.equal(shop.eventKey, 'evt_demo_01');
  assert.equal(stripe.eventKey, 'evt_9');
  // GitHub's delivery id is not signed, so the key comes from the signed bytes.
  assert.match(github.eventKey, /^sha_[0-9a-f]{32}$/);
  assert.equal(mapOrder(github.envelope).eventId, github.eventKey);
  assert.equal(shop.fingerprint, stripe.fingerprint);
  // A missing id never drops the event: it is keyed by its bytes instead.
  assert.match(identify('shop', { order: details }, raw({ order: details })).eventKey, /^sha_/);
});

test('field order does not change the fingerprint, content does', () => {
  const key = body => identify('shop', body, Buffer.from(JSON.stringify(body))).fingerprint;
  assert.equal(key({ event_id: 'a', order: { x: 1, y: [2, { z: 3, w: 4 }] } }), key({ order: { y: [2, { w: 4, z: 3 }], x: 1 }, event_id: 'a' }));
  assert.notEqual(key({ event_id: 'a', order: { x: 1 } }), key({ event_id: 'a', order: { x: 2 } }));
});

test('deeply nested payloads are detected without recursion', () => {
  let value = {};
  for (let i = 0; i < 20_000; i++) value = [value];
  assert.equal(tooDeep(value), true);
  assert.equal(tooDeep(example), false);
});
