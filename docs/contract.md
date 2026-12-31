# Contract

The demo's synthetic contract. It is not a description of any third-party API.

## Signatures

`POST /hooks/{source}` with `Content-Type: application/json`, at most 64 KiB. The signature is HMAC-SHA256 over the exact bytes of the body.

| Source | Headers | Signed content | Time window |
| --- | --- | --- | --- |
| `shop` | `x-webhook-timestamp: 1700000000` and `x-webhook-signature: v1=<hex>` | `<timestamp>.<body>` | yes |
| `stripe` | `stripe-signature: t=1700000000,v1=<hex>` | `<timestamp>.<body>` | yes |
| `github` | `x-hub-signature-256: sha256=<hex>` | `<body>` | no, the scheme has none |

The timestamp is in Unix seconds and may differ from the receiver's clock by 300 seconds either way (`WEBHOOK_TOLERANCE_SECONDS`).

## Payloads

| Source | Event id | Order |
| --- | --- | --- |
| `shop` | `event_id` | `order` |
| `stripe` | `id` | `data.object` |
| `github` | `sha_` plus a hash of the signed body (the delivery id header is not signed) | `order` |

```json
{
  "event_id": "evt_1044",
  "order": { "id": "order_1044", "quantity": "1", "unit_price": "12.95", "currency": "CAD" },
  "customer": { "email": "noor@example.invalid" }
}
```

If the event id is missing or unusable, the order is still kept, keyed by the hash of its bytes, and lands in the dead letter.

## Order rules

| Input | Rule | Sent as |
| --- | --- | --- |
| event id | 1 to 64 ASCII letters, digits, underscores or hyphens | `eventId` |
| `order.id` | Same rule | `orderId` |
| `order.quantity` | Whole number or digit string, 1 to 1000 | integer `quantity` |
| `order.unit_price` | String with 1 to 6 whole digits and exactly two decimals | integer `unitPriceCents` |
| `order.currency` | `CAD` | `currency` |

Other fields are ignored and never forwarded. Every failing field is reported together, without echoing its value.

## Answers to the sender

| Status | Meaning |
| --- | --- |
| 202 `accepted` | Saved. Delivery happens afterwards. Includes `problems` when the order cannot be mapped |
| 200 `duplicate` | Already stored; nothing new is queued |
| 409 `EVENT_CONTENT_CONFLICT` | The id was used before with a different order |
| 401 | `MISSING_SIGNATURE`, `MALFORMED_SIGNATURE`, `SIGNATURE_MISMATCH` or `TIMESTAMP_OUT_OF_TOLERANCE` |
| 400, 413, 415 | Not a JSON object (or nested more than 32 levels), too large, wrong content type |
| 404 | Unknown source, or one with no secret configured |
| 405 | A method other than POST |
| 503 | Could not save. Send it again |

A conflict compares the order itself, with keys sorted, so delivery details that change between retries do not count.

## What the destination receives

```http
POST /orders
Content-Type: application/json
Idempotency-Key: shop:evt_1044
X-Delivery-Attempt: 1
Authorization: Bearer <DESTINATION_TOKEN, when set>

{"eventId":"evt_1044","orderId":"order_1044","quantity":1,"unitPriceCents":1295,"currency":"CAD"}
```

| Destination answers | Receiver does |
| --- | --- |
| 2xx | Marks it delivered |
| 408, 425, 429, 5xx, timeout, no connection | Retries with backoff, honouring `Retry-After` |
| Anything else, redirects included | Dead letter at once. Redirects are not followed |

The key stays the same across retries, restarts and replays. A destination should answer 2xx to a key it has already applied.
