# Changelog

## 1.0.0 (2026-12-30)

The case study grew into a small webhook receiver. This is a breaking change.

- Signature verification for timestamped HMAC, Stripe-style and GitHub-style schemes, with secret rotation.
- A durable SQLite inbox and queue: idempotency, conflicts, retries with backoff and jitter, dead letter, replay, and lease-based recovery after a crash.
- A dashboard with delivery timelines, failure reasons and the before and after of the mapping repair.
- CLI with `--json`, a JSON REST API and an MCP server.
- `npm run demo` tells the whole story, including killing the receiver mid delivery, and checks every step.
- Webhooks and the dashboard listen on separate ports; the dashboard stays on loopback.
- Removed: the `ReplayLedger` library, `npm run lab` and the one-shot sender. Databases from 0.2.0 are not read.
- New dependencies: `@modelcontextprotocol/server` and `zod`.
- Centered README header with a project logo.

## 0.2.0 (2026-10-03)

Add a synthetic SQLite delivery ledger, duplicate/concurrent handling, atomic local fulfillment, restart/replay tests and expected/actual failure lab. No third-party dependencies. Version 0.1.0 artifacts and tag are preserved. No website or live service changes.

## 0.1.0 (2026-10-03)

Initial portfolio release with a runnable synthetic demonstration, documented boundaries, automated acceptance tests and Windows/Ubuntu CI.
