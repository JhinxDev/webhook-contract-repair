<p align="center">
  <img src="docs/assets/logo.svg" width="88" height="88" alt="Webhook Contract Repair" />
</p>

<h1 align="center">Webhook Contract Repair</h1>

<p align="center">
  <strong>Webhooks that stop losing orders.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-E11D48?style=flat-square" alt="License: MIT" /></a>
  <a href="https://github.com/JhinxDev/webhook-contract-repair/releases/latest"><img src="https://img.shields.io/github/v/release/JhinxDev/webhook-contract-repair?label=release&color=A855F7&style=flat-square" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/Node.js-24.15%2B-38BDF8?style=flat-square" alt="Node.js 24.15 or newer" />
  <a href="https://github.com/JhinxDev/webhook-contract-repair/actions/workflows/ci.yml"><img src="https://github.com/JhinxDev/webhook-contract-repair/actions/workflows/ci.yml/badge.svg" alt="Verify example" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a> ·
  <a href="#what-it-guarantees">Guarantees</a> ·
  <a href="#adapt-it-to-your-system">Adapt It</a> ·
  <a href="#interfaces">Interfaces</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

**Webhook Contract Repair** is a small, self-hosted webhook receiver: it checks signatures, saves each order before answering, delivers it with retries, and keeps whatever failed where you can see why and replay it. It runs on Node.js and one SQLite file, with synthetic demo data and no accounts or API keys. Built by a solo developer; report edge cases or bugs on [GitHub Issues](https://github.com/JhinxDev/webhook-contract-repair/issues).

![Dashboard showing an order that failed with HTTP 422 under a broken mapping and was delivered with HTTP 201 after the repair](docs/screenshots/overview.png)

## Quick start

Needs Node.js 24.15.0 or newer. Everything runs on `127.0.0.1`.

```sh
git clone https://github.com/JhinxDev/webhook-contract-repair.git
cd webhook-contract-repair
npm ci --ignore-scripts
npm run demo
```

The demo prints a dashboard address (normally `http://127.0.0.1:4181`), then tells a story against the real receiver and checks every step:

1. A signed order arrives and is delivered.
2. The provider sends it again: ignored. Then it reuses the event id with other content: 409.
3. A price is changed after signing: 401.
4. A genuine request is captured and played back an hour later: 401.
5. A mapping bug sends `{}`. The destination answers **422** and two orders wait in the dead letter.
6. A payload in the wrong shape is kept, explained field by field, and never sent.
7. The destination goes down. The receiver backs off and delivers when it returns.
8. The receiver process is **killed mid delivery**. After restart the order is sent again with the same key and applied once.
9. The mapping is repaired and a dead order is replayed: **201**.

The dashboard then stays up so you can press the buttons yourself. `npm test` runs the tests.

## What it guarantees

Each line has a test behind it.

- **202 means saved.** The signed original is committed to disk before the answer. If saving fails the answer is 503, so the sender knows to send it again.
- **Nothing unsigned or altered is stored or sent.** HMAC-SHA256 over the raw bytes, compared in constant time. Timestamped schemes also refuse requests older or newer than 300 seconds.
- **One event id, one queued order.** A repeat is acknowledged and ignored. The same id with a different order is refused with 409.
- **Delivery is at least once.** An accepted order is retried until the destination takes it, or it moves to the dead letter with the reason. It is not dropped silently.
- **A crash does not lose it.** Tests kill the real process mid delivery and check the redelivery.
- **Replay uses today's mapping.** The stored payload is the original, so a fix applies to orders that already failed.
- **The public port only takes webhooks.** The dashboard and API are a second port bound to `127.0.0.1`.

### Why "at least once" and not "exactly once"

If the destination applies an order and the answer is lost, the receiver cannot know. It sends the order again with the same `Idempotency-Key` header. **Your destination has to treat a repeated key as already done.** If it cannot, a timeout or a crash can produce a duplicate there.

![Delivery timeline after the receiver was killed mid delivery: the destination reports it had already applied the order](docs/screenshots/detail.png)

### What it does not do

- No ordering guarantee. Retries and parallel sends can reorder events.
- No TLS or rate limiting. Put a reverse proxy in front of the webhook port.
- No login on the dashboard. It is loopback only; reach a server's dashboard through an SSH tunnel that keeps the port number (`ssh -L 4181:127.0.0.1:4181 you@server`).
- GitHub-style signatures carry no timestamp, so a captured request can be sent again at any time. It is recognised as a duplicate as long as the original row exists.
- GitHub-style events are keyed by a hash of the signed body, so two events with identical bytes count as one.
- Stored payloads are the originals and may hold personal data. There is no retention job; decide on one before real use.
- One SQLite file on a local disk. It is not for several machines, network file systems or very high volume. Process crashes are tested; power loss and disk corruption are not.
- No alerting. Someone has to look at the dead letter, the CLI or the API.
- The `stripe` and `github` sources copy those signature schemes, not their event formats.

## How it works

| What goes wrong | What happens here |
| --- | --- |
| A field moves in the payload and the integration sends an empty order | The destination's 422 and the exact request sent are recorded; fix the mapping and replay the stored original |
| The provider retries and the customer is charged or shipped twice | The event id is unique; a repeat is answered 200 and not queued again |
| The destination is down for ten minutes | Retries with exponential backoff, then a dead letter you can replay |
| The server restarts halfway through a send | A lease expires and the order is sent again with the same idempotency key |
| Someone posts a fake or old request | Refused on the signature before the body is parsed or stored |

```mermaid
flowchart LR
    S[Sender] -->|signed POST| V{Signature and time}
    V -->|no| R[401, logged]
    V -->|yes| I[(SQLite inbox)]
    I -->|202 after commit| S
    I --> W[Worker claims a lease]
    W --> M[Validate and map]
    M -->|wrong shape| D[Dead letter]
    M --> P[POST with Idempotency-Key]
    P -->|2xx| OK[Delivered]
    P -->|408, 425, 429, 5xx, timeout| B[Back off] --> W
    P -->|other 4xx, redirect| D
    B -->|attempts used up| D
    D -->|replay| I
```

Mapping happens at send time, not at receipt. That is the difference between repairing a bug and asking a provider to resend a week of orders. The [case study](docs/case-study.md) walks through the original 422.

## Adapt it to your system

1. **Describe the sender** in [src/sources.mjs](src/sources.mjs): its signature scheme, where its event id is, where the order sits. Another signature scheme goes in [src/signatures.mjs](src/signatures.mjs).
2. **Write your mapping** in [src/map-order.mjs](src/map-order.mjs). Keep the field checks strict and build the output field by field, so private data cannot slip through.
3. **Put your settings in `.env`** (git ignores it) and start the receiver:

```ini
# https, or http on loopback
DESTINATION_URL=https://api.example.com/orders
# optional, sent as a Bearer token
DESTINATION_TOKEN=replace-me
# at least 16 characters, from your provider
WEBHOOK_SECRET_SHOP=replace-me-with-your-signing-secret
```

```sh
node --env-file=.env src/cli.mjs serve   # webhooks on 4180, dashboard on 4181
```

4. **Check your destination**: 2xx for success and for a repeated `Idempotency-Key`, 408, 425, 429 or 5xx for "try again", any other 4xx for "this will never work".
5. **Expose only the webhook port**, behind TLS.

A source without a secret stays closed. All settings, including secret rotation and retry timing, are in [docs/interfaces.md](docs/interfaces.md); payload and header rules are in [docs/contract.md](docs/contract.md).

## Interfaces

| Use | How |
| --- | --- |
| Dashboard | Timeline, reasons, before and after, one-click replay |
| CLI | `npm run cli -- list --status dead`, `show 4`, `replay --dead`, all with `--json` |
| REST | `GET /api/events`, `GET /api/events/:id`, `POST /api/events/:id/replay` |
| MCP | `node src/cli.mjs mcp`, a stdio server so an agent can find failures and replay them |

With the demo running, try `npm run cli -- list --db data/demo.sqlite`. Details: [docs/interfaces.md](docs/interfaces.md).

## Need this for your own system?

I take this on as freelance work: repairing a webhook that drops or duplicates orders, connecting two APIs, or building an MCP server for your tools.

- [Fiverr](https://www.fiverr.com/jhinxdev)
- [Upwork](https://www.upwork.com/freelancers/~01d75489350d6ed656)

## Provenance

A personal project on synthetic data, built with AI-assisted coding under the author's direction and testing. It is not a record of client work. See [PROVENANCE.md](PROVENANCE.md), [SECURITY.md](SECURITY.md) and [CONTRIBUTING.md](CONTRIBUTING.md). MIT licensed, see [LICENSE](LICENSE).
