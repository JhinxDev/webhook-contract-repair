/**
 * The destination contract: five fields, nothing else. Money arrives as a
 * decimal string and leaves as integer cents.
 */
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
export const isId = value => typeof value === 'string' && ID.test(value);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isQuantity = value => (typeof value === 'number' || (typeof value === 'string' && /^[1-9]\d*$/.test(value)))
  && Number.isSafeInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 1000;

/** Name the received type without echoing the value: errors must not leak payload data. */
function received(value) {
  if (value === undefined) return 'nothing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list';
  if (typeof value === 'number') return Number.isInteger(value) ? 'a whole number' : 'a decimal number';
  return { string: 'a string', object: 'an object', boolean: 'true or false' }[typeof value] ?? typeof value;
}

/**
 * Every problem with an order envelope, so one look explains a rejected payload.
 * @param {unknown} input `{ body: { event_id, order: { id, quantity, unit_price, currency } } }`
 * @returns {{ field: string, code: string, message: string }[]}
 */
export function validateOrder(input) {
  if (!isRecord(input) || !isRecord(input.body) || !isRecord(input.body.order)) {
    return [{ field: 'order', code: 'INVALID_ENVELOPE', message: `order must be an object; received ${received(input?.body?.order)}` }];
  }
  const { event_id: eventId, order } = input.body;
  const problems = [];
  const fail = (field, code, rule, value) => problems.push({ field, code, message: `${field} must be ${rule}; received ${received(value)}` });

  const idRule = '1 to 64 letters, digits, underscores or hyphens';
  if (!isId(eventId)) fail('event_id', 'INVALID_ID', idRule, eventId);
  if (!isId(order.id)) fail('order.id', 'INVALID_ID', idRule, order.id);
  if (!isQuantity(order.quantity)) fail('order.quantity', 'INVALID_QUANTITY', 'a whole number from 1 to 1000', order.quantity);
  if (typeof order.unit_price !== 'string' || !/^\d{1,6}\.\d{2}$/.test(order.unit_price)) {
    fail('order.unit_price', 'INVALID_PRICE', 'a decimal string with two decimals, like "19.95"', order.unit_price);
  }
  if (order.currency !== 'CAD') fail('order.currency', 'UNSUPPORTED_CURRENCY', '"CAD"', order.currency);
  return problems;
}

/**
 * Map a parsed order envelope to the order API's five-field contract.
 * Throws a stable error code; `error.problems` lists every issue.
 * @param {unknown} input
 * @returns {{ eventId: string, orderId: string, quantity: number, unitPriceCents: number, currency: 'CAD' }}
 */
export function mapOrder(input) {
  const problems = validateOrder(input);
  if (problems.length) throw Object.assign(new Error(problems[0].code), { problems });

  const { event_id: eventId, order } = input.body;
  // Whole and fractional digits are parsed apart: multiplying a floating-point
  // price by 100 can lose a cent.
  const [whole, fraction] = order.unit_price.split('.');

  // An allowlisted object. Customer and internal fields cannot leak by spread.
  return {
    eventId,
    orderId: order.id,
    quantity: Number(order.quantity),
    unitPriceCents: Number(whole) * 100 + Number(fraction),
    currency: order.currency
  };
}
