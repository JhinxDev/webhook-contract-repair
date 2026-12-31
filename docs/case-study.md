# From a rejected order to a receiver that keeps it

A synthetic scenario, not client work.

## The bug

An order webhook carries its fields under `body.order`. The order API expects five flat fields. The first mapping read from the top level, every property came out undefined, JSON serialisation dropped them, and the request body was `{}`. The API answered **422**.

"The API is broken" is too broad. Putting the received payload, the sent request and the answer side by side shows the fault is the transformation between two contracts. That is why the dashboard shows those three together.

## The repair

[src/map-order.mjs](../src/map-order.mjs) reads the right level, validates each field, turns a quantity string into an integer and a decimal price into exact cents (whole and fraction parsed separately, no floating point), and builds the output field by field so customer data stays behind.

The broken mapping is kept in [fixtures/payload.mjs](../fixtures/payload.mjs), used only by the demo and the tests, and the destination fixture validates on its own, without importing the repaired code.

## Why fixing the mapping was not enough

A corrected function helps the next order. The ones already rejected are still lost unless something kept them, and the same integration can lose orders in other ways. So the repair grew into a receiver:

| Decision | Reason |
| --- | --- |
| Store the signed original, map at send time | A fix applies to orders that already failed |
| Answer 202 only after the commit | An acknowledgement the disk can keep |
| Accept an authentic order even when its shape is wrong | Refusing it means hoping the provider keeps retrying |
| Retry only what can succeed | A 422 sent eight times is still a 422 |
| Lease each job, write the request before sending it | A killed process leaves evidence and the job comes back |
| Same idempotency key on every send | The destination can tell a repeat from a new order |

## Limits

Delivery is at least once, not exactly once. A client project would start from a sanitised failing request and the real destination's documentation, then add that provider's schema, its error meanings, access, retention and monitoring. The [README](../README.md#what-it-does-not-do) lists what is left out.
